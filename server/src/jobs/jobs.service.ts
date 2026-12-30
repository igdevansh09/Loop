import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleDestroy,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { REDIS_CLIENT } from '../redis/redis.module.js';
import { SupabaseService } from '../supabase/supabase.service.js';
import {
  LOOP_JOBS_QUEUE,
  type IngestProfileJobData,
  type IngestTeamJobData,
  type JobRecord,
  type JobType,
  type LoopJobData,
} from './jobs.types.js';

/**
 * Coordinates durable DB job rows (Supabase) with fast async execution (BullMQ).
 * Flow: insert 'queued' row -> enqueue BullMQ job using the same UUID -> return 202.
 */
@Injectable()
export class JobsService implements OnModuleDestroy {
  private readonly logger = new Logger(JobsService.name);
  private readonly queue: Queue<LoopJobData>;

  constructor(
    @Inject(SupabaseService) private readonly supabase: SupabaseService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {
    this.queue = new Queue<LoopJobData>(LOOP_JOBS_QUEUE, {
      connection: this.redis,
      defaultJobOptions: {
        attempts: 3,
        backoff: {
          type: 'exponential',
          delay: 1000,
        },
        removeOnComplete: 100,
        removeOnFail: 200,
      },
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue.close();
  }

  private async createAndEnqueue(params: {
    userId: string;
    type: JobType;
    payload: Record<string, unknown>;
    buildJobData: (jobRecordId: string) => LoopJobData;
    beforeEnqueue?: (jobRecordId: string) => Promise<void>;
    onEnqueueError?: (jobRecordId: string) => Promise<void>;
  }): Promise<JobRecord> {
    const { data: row, error: insertError } = await this.supabase.admin
      .from('jobs')
      .insert({
        user_id: params.userId,
        type: params.type,
        status: 'queued',
        payload: params.payload,
      })
      .select('*')
      .single<JobRecord>();

    if (insertError || !row) {
      this.logger.error(`Failed to create job row: ${insertError?.message}`);
      throw new ServiceUnavailableException('Could not create job record');
    }

    try {
      if (params.beforeEnqueue) {
        await params.beforeEnqueue(row.id);
      }

      await this.queue.add(params.type, params.buildJobData(row.id), {
        // Using the Supabase UUID as BullMQ jobId prevents duplicate queuing.
        jobId: row.id,
      });

      await this.supabase.admin
        .from('jobs')
        .update({ bull_job_id: row.id })
        .eq('id', row.id);

      return { ...row, bull_job_id: row.id };
    } catch (error) {
      if (params.onEnqueueError) {
        await params.onEnqueueError(row.id).catch(() => undefined);
      }

      const reason =
        error instanceof Error ? error.message : 'Queue unavailable';
      this.logger.error(`Failed to enqueue job ${row.id}: ${reason}`);

      await this.supabase.admin
        .from('jobs')
        .update({ status: 'failed', error: `Enqueue failed: ${reason}` })
        .eq('id', row.id);

      throw new ServiceUnavailableException('Job queue unavailable');
    }
  }

  async enqueuePing(userId: string, message?: string): Promise<JobRecord> {
    return this.createAndEnqueue({
      userId,
      type: 'ping',
      payload: message ? { message } : {},
      buildJobData: (jobRecordId) => ({
        jobRecordId,
        userId,
        message,
      }),
    });
  }

  async enqueueProfileIngestion(params: {
    userId: string;
    githubHandle: string;
    usedFreeTier: boolean;
    hasByokKey: boolean;
    force?: boolean;
    beforeEnqueue?: (jobRecordId: string) => Promise<void>;
    onEnqueueError?: (jobRecordId: string) => Promise<void>;
  }): Promise<JobRecord> {
    return this.createAndEnqueue({
      userId: params.userId,
      type: 'ingest_profile',
      // Never store API keys in payload — only a boolean flag!
      payload: {
        githubHandle: params.githubHandle,
        hasByokKey: params.hasByokKey,
        force: Boolean(params.force),
      },
      buildJobData: (jobRecordId): IngestProfileJobData => ({
        jobRecordId,
        userId: params.userId,
        githubHandle: params.githubHandle,
        usedFreeTier: params.usedFreeTier,
        hasByokKey: params.hasByokKey,
        force: params.force,
      }),
      beforeEnqueue: params.beforeEnqueue,
      onEnqueueError: params.onEnqueueError,
    });
  }

  async enqueueTeamIngestion(
    userId: string,
    teamId: string,
  ): Promise<JobRecord> {
    return this.createAndEnqueue({
      userId,
      type: 'ingest_team',
      payload: { teamId },
      buildJobData: (jobRecordId): IngestTeamJobData => ({
        jobRecordId,
        userId,
        teamId,
      }),
    });
  }

  async getJobForUser(jobId: string, userId: string): Promise<JobRecord> {
    const { data: row, error } = await this.supabase.admin
      .from('jobs')
      .select('*')
      .eq('id', jobId)
      .eq('user_id', userId)
      .maybeSingle<JobRecord>();

    if (error) {
      this.logger.error(`Failed to read job ${jobId}: ${error.message}`);
      throw new ServiceUnavailableException('Could not read job record');
    }

    if (!row) {
      // Return 404 for both missing jobs and jobs owned by someone else.
      throw new NotFoundException('Job not found');
    }

    return row;
  }
}
