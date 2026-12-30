import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { type Job, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { APP_ENV, type AppEnv } from '../config/env.js';
import { IngestionService } from '../ingestion/ingestion.service.js';
import { SupabaseService } from '../supabase/supabase.service.js';
import {
  LOOP_JOBS_QUEUE,
  type IngestProfileJobData,
  type IngestTeamJobData,
  type LoopJobData,
  type PingJobData,
} from './jobs.types.js';

/**
 * BullMQ background worker handling ping, profile ingestion, and team indexing.
 * Lives in IngestionModule (not JobsModule) to keep module dependencies acyclic.
 */
@Injectable()
export class JobsWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(JobsWorker.name);
  private workerConnection: Redis | null = null;
  private worker: Worker<LoopJobData> | null = null;

  constructor(
    @Inject(APP_ENV) private readonly env: AppEnv,
    @Inject(SupabaseService) private readonly supabase: SupabaseService,
    @Inject(IngestionService) private readonly ingestion: IngestionService,
  ) {}

  onModuleInit(): void {
    if (!this.env.ENABLE_WORKER) {
      this.logger.log('Worker disabled (ENABLE_WORKER=false).');
      return;
    }

    // BullMQ workers require maxRetriesPerRequest: null for blocking commands.
    this.workerConnection = new Redis(this.env.REDIS_URL, {
      maxRetriesPerRequest: null,
    });
    this.workerConnection.on('error', (error) => {
      this.logger.error(`Worker Redis error: ${error.message}`);
    });

    this.worker = new Worker<LoopJobData>(
      LOOP_JOBS_QUEUE,
      async (job) => this.processJob(job),
      {
        connection: this.workerConnection,
        concurrency: 2,
      },
    );

    this.worker.on('completed', (job) => {
      this.logger.log(`Job ${job.id} (${job.name}) completed.`);
    });

    this.worker.on('failed', async (job, error) => {
      this.logger.error(
        `Job ${job?.id ?? 'unknown'} (${job?.name ?? 'unknown'}) failed: ${error.message}`,
      );
      if (job?.data.jobRecordId) {
        const isFinalAttempt = job.attemptsMade >= (job.opts.attempts ?? 1);
        if (isFinalAttempt) {
          await this.supabase.admin
            .from('jobs')
            .update({
              status: 'failed',
              attempts: job.attemptsMade,
              error: error.message,
            })
            .eq('id', job.data.jobRecordId);
        }
      }
    });

    this.logger.log(`Worker listening on queue "${LOOP_JOBS_QUEUE}".`);
  }

  async onModuleDestroy(): Promise<void> {
    if (this.worker) {
      await this.worker.close();
      this.worker = null;
    }
    if (this.workerConnection) {
      await this.workerConnection.quit();
      this.workerConnection = null;
    }
  }

  private async processJob(
    job: Job<LoopJobData>,
  ): Promise<Record<string, unknown>> {
    const attemptNumber = job.attemptsMade + 1;

    await this.supabase.admin
      .from('jobs')
      .update({
        status: 'active',
        attempts: attemptNumber,
        error: null,
      })
      .eq('id', job.data.jobRecordId);

    let result: Record<string, unknown>;

    if (job.name === 'ping') {
      const data = job.data as PingJobData;
      await new Promise((resolve) => setTimeout(resolve, 1000));
      result = {
        echo: data.message ?? 'pong',
        processedAt: new Date().toISOString(),
        attempt: attemptNumber,
      };
    } else if (job.name === 'ingest_profile') {
      const data = job.data as IngestProfileJobData;
      const summary = await this.ingestion.ingestProfile(data);
      result = { ...summary, attempt: attemptNumber };
    } else if (job.name === 'ingest_team') {
      const data = job.data as IngestTeamJobData;
      const summary = await this.ingestion.ingestTeam(data.teamId);
      result = { ...summary, attempt: attemptNumber };
    } else {
      throw new Error(`Unsupported job type: ${job.name}`);
    }

    await this.supabase.admin
      .from('jobs')
      .update({
        status: 'completed',
        attempts: attemptNumber,
        result,
      })
      .eq('id', job.data.jobRecordId);

    return result;
  }
}
