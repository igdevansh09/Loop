import { type DynamicModule, Global, Module } from '@nestjs/common';
import { APP_ENV, type AppEnv } from './env.js';

/**
 * Exposes validated AppEnv globally so encapsulated feature modules
 * (SupabaseModule, RedisModule, HealthModule, JobsModule) can inject APP_ENV.
 */
@Global()
@Module({})
export class AppConfigModule {
  static forRoot(env: AppEnv): DynamicModule {
    return {
      module: AppConfigModule,
      providers: [
        {
          provide: APP_ENV,
          useValue: env,
        },
      ],
      exports: [APP_ENV],
    };
  }
}
