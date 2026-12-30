import { Module } from '@nestjs/common';
import { EvidenceService } from './evidence.service.js';
import { RagController } from './rag.controller.js';
import { RagService } from './rag.service.js';

@Module({
  controllers: [RagController],
  providers: [EvidenceService, RagService],
  exports: [EvidenceService, RagService],
})
export class RagModule {}
