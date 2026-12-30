import { type DynamicModule, Global, Module } from '@nestjs/common';
import { APP_ENV, type AppEnv } from './env.js';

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
