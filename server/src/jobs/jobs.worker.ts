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
import { SupabaseService } from '../supabase/supabase.service.js';
import { LOOP_JOBS_QUEUE, type PingJobData } from './jobs.types.js';

/**
 * BullMQ background worker.
 * Runs inside the same Node process on free Render hosting (ENABLE_WORKER=true),
 * and can be moved to a separate worker service later by toggling ENABLE_WORKER=false.
 */
@Injectable()
export class JobsWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(JobsWorker.name);
  private workerConnection: Redis | null = null;
  private worker: Worker<PingJobData> | null = null;

  constructor(
    @Inject(APP_ENV) private readonly env: AppEnv,
    @Inject(SupabaseService) private readonly supabase: SupabaseService,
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

    this.worker = new Worker<PingJobData>(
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
        `Job ${job?.id ?? 'unknown'} failed: ${error.message}`,
      );
      if (job?.data.jobRecordId) {
        const isFinalAttempt =
          job.attemptsMade >= (job.opts.attempts ?? 1);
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
    job: Job<PingJobData>,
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

    if (job.name === 'ping') {
      // Simulate a small async unit of work to verify queue -> worker -> DB flow.
      await new Promise((resolve) => setTimeout(resolve, 1000));

      const result = {
        echo: job.data.message ?? 'pong',
        processedAt: new Date().toISOString(),
        attempt: attemptNumber,
      };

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

    throw new Error(`Unsupported job type: ${job.name}`);
  }
}
