import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { createAppModule } from './app.module.js';
import { loadEnv } from './config/env.js';

function tryLoadDotEnv(): void {
  try {
    // Node 22/24 built-in .env loader (no extra dependency needed).
    process.loadEnvFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
}

async function bootstrap(): Promise<void> {
  tryLoadDotEnv();
  const env = loadEnv();
  const logger = new Logger('Bootstrap');

  const AppModule = createAppModule(env);
  const app = await NestFactory.create(AppModule);

  const allowedOrigins = env.CORS_ORIGINS.split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  app.enableCors({
    origin: allowedOrigins.length > 0 ? allowedOrigins : false,
    credentials: true,
  });

  // Ensures BullMQ worker & Redis connections close cleanly on SIGTERM/SIGINT.
  app.enableShutdownHooks();

  await app.listen(env.PORT);
  logger.log(
    `Loop server listening on http://localhost:${env.PORT} (worker=${env.ENABLE_WORKER})`,
  );
}

bootstrap().catch((error) => {
  console.error('Fatal startup error:', error);
  process.exit(1);
});
