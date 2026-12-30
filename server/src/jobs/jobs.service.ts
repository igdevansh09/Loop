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
  type JobRecord,
  type PingJobData,
} from './jobs.types.js';

/**
 * Coordinates durable DB job rows (Supabase) with fast async execution (BullMQ).
 * Flow: insert 'queued' row -> enqueue BullMQ job using the same UUID -> return 202.
 */
@Injectable()
export class JobsService implements OnModuleDestroy {
  private readonly logger = new Logger(JobsService.name);
  private readonly queue: Queue<PingJobData>;

  constructor(
    @Inject(SupabaseService) private readonly supabase: SupabaseService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {
    this.queue = new Queue<PingJobData>(LOOP_JOBS_QUEUE, {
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

  async enqueuePing(userId: string, message?: string): Promise<JobRecord> {
    const safePayload = message ? { message } : {};

    const { data: row, error: insertError } = await this.supabase.admin
      .from('jobs')
      .insert({
        user_id: userId,
        type: 'ping',
        status: 'queued',
        payload: safePayload,
      })
      .select('*')
      .single<JobRecord>();

    if (insertError || !row) {
      this.logger.error(`Failed to create job row: ${insertError?.message}`);
      throw new ServiceUnavailableException('Could not create job record');
    }

    try {
      await this.queue.add(
        'ping',
        {
          jobRecordId: row.id,
          userId,
          message,
        },
        {
          // Using the Supabase UUID as BullMQ jobId prevents duplicate queuing.
          jobId: row.id,
        },
      );

      await this.supabase.admin
        .from('jobs')
        .update({ bull_job_id: row.id })
        .eq('id', row.id);

      return { ...row, bull_job_id: row.id };
    } catch (error) {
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
