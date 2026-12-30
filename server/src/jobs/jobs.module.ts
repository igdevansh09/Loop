import { Module } from '@nestjs/common';
import { JobsController } from './jobs.controller.js';
import { JobsService } from './jobs.service.js';
import { JobsWorker } from './jobs.worker.js';

@Module({
  controllers: [JobsController],
  providers: [JobsService, JobsWorker],
  exports: [JobsService],
})
export class JobsModule {}
