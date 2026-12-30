import { Controller, Get, HttpCode, HttpStatus, Inject, Res } from '@nestjs/common';
import { QdrantClient } from '@qdrant/js-client-rest';
import type { Response } from 'express';
import type { Redis } from 'ioredis';
import { APP_ENV, type AppEnv } from '../config/env.js';
import { REDIS_CLIENT } from '../redis/redis.module.js';

interface DependencyCheck {
  status: 'up' | 'down';
  error?: string;
}

/**
 * Public readiness check used by Render and local smoke tests.
 * Reports Redis and Qdrant reachability without leaking secrets.
 */
@Controller('health')
export class HealthController {
  private readonly qdrant: QdrantClient;

  constructor(
    @Inject(APP_ENV) private readonly env: AppEnv,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {
    this.qdrant = new QdrantClient({
      url: env.QDRANT_URL,
      apiKey: env.QDRANT_API_KEY,
    });
  }

  @Get()
  @HttpCode(HttpStatus.OK)
  async check(@Res({ passthrough: true }) res: Response) {
    const [redisCheck, qdrantCheck] = await Promise.all([
      this.checkRedis(),
      this.checkQdrant(),
    ]);

    const healthy = redisCheck.status === 'up' && qdrantCheck.status === 'up';
    if (!healthy) {
      res.status(HttpStatus.SERVICE_UNAVAILABLE);
    }

    return {
      status: healthy ? 'ok' : 'degraded',
      workerEnabled: this.env.ENABLE_WORKER,
      checks: {
        redis: redisCheck,
        qdrant: qdrantCheck,
        supabase: { status: 'configured' },
      },
      timestamp: new Date().toISOString(),
    };
  }

  private async checkRedis(): Promise<DependencyCheck> {
    try {
      const pong = await this.redis.ping();
      return pong === 'PONG'
        ? { status: 'up' }
        : { status: 'down', error: `Unexpected ping reply: ${pong}` };
    } catch (error) {
      return {
        status: 'down',
        error: error instanceof Error ? error.message : 'Redis check failed',
      };
    }
  }

  private async checkQdrant(): Promise<DependencyCheck> {
    try {
      await this.qdrant.getCollections();
      return { status: 'up' };
    } catch (error) {
      return {
        status: 'down',
        error: error instanceof Error ? error.message : 'Qdrant check failed',
      };
    }
  }
}
