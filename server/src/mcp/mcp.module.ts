import { Module } from '@nestjs/common';
import { MatchingModule } from '../matching/matching.module.js';
import { RagModule } from '../rag/rag.module.js';
import { LoopToolsService } from './loop-tools.service.js';

@Module({
  imports: [RagModule, MatchingModule],
  providers: [LoopToolsService],
  exports: [LoopToolsService],
})
export class McpModule {}
