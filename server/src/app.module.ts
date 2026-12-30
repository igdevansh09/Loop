import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { AuthModule } from './auth/auth.module.js';
import { AppConfigModule } from './config/config.module.js';
import type { AppEnv } from './config/env.js';
import { HealthModule } from './health/health.module.js';
import { JobsModule } from './jobs/jobs.module.js';
import { RedisModule } from './redis/redis.module.js';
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
      AuthModule,
      HealthModule,
      JobsModule,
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
