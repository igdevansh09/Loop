import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { AgentModule } from './agent/agent.module.js';
import { AiModule } from './ai/ai.module.js';
import { AuthModule } from './auth/auth.module.js';
import { AppConfigModule } from './config/config.module.js';
import type { AppEnv } from './config/env.js';
import { HealthModule } from './health/health.module.js';
import { IngestionModule } from './ingestion/ingestion.module.js';
import { JobsModule } from './jobs/jobs.module.js';
import { MatchingModule } from './matching/matching.module.js';
import { McpModule } from './mcp/mcp.module.js';
import { QdrantModule } from './qdrant/qdrant.module.js';
import { RagModule } from './rag/rag.module.js';
import { RedisModule } from './redis/redis.module.js';
import { SecurityModule } from './security/security.module.js';
import { SupabaseModule } from './supabase/supabase.module.js';

export function createAppModule(env: AppEnv) {
  @Module({
    imports: [
      AppConfigModule.forRoot(env),
      ThrottlerModule.forRoot([
        {
          name: 'default',
          ttl: 60_000,
          limit: 60,
        },
      ]),
      SupabaseModule,
      RedisModule,
      QdrantModule,
      AiModule,
      SecurityModule,
      AuthModule,
      HealthModule,
      JobsModule,
      IngestionModule,
      MatchingModule,
      RagModule,
      McpModule,
      AgentModule,
    ],
    providers: [
      {
        provide: APP_GUARD,
        useClass: ThrottlerGuard,
      },
    ],
  })
  class AppModule {}

  return AppModule;
}
