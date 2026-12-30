import { Module } from '@nestjs/common';
import { JobsModule } from '../jobs/jobs.module.js';
import { JobsWorker } from '../jobs/jobs.worker.js';
import { GitHubService } from './github.service.js';
import { IngestionController } from './ingestion.controller.js';
import { IngestionService } from './ingestion.service.js';

@Module({
  imports: [JobsModule],
  controllers: [IngestionController],
  providers: [GitHubService, IngestionService, JobsWorker],
  exports: [GitHubService, IngestionService],
})
export class IngestionModule {}
