import { HttpStatus } from '@nestjs/common';
import type { Response } from 'express';
import type { Redis } from 'ioredis';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppEnv } from '../src/config/env.js';
import { HealthController } from '../src/health/health.controller.js';

const mockGetCollections = vi.fn();

vi.mock('@qdrant/js-client-rest', () => ({
  QdrantClient: class MockQdrantClient {
    getCollections = mockGetCollections;
  },
}));

const baseEnv: AppEnv = {
  NODE_ENV: 'test',
  PORT: 3000,
  ENABLE_WORKER: true,
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-key',
  REDIS_URL: 'redis://localhost:6379',
  QDRANT_URL: 'http://localhost:6333',
  CORS_ORIGINS: '',
  GEMINI_TEXT_MODEL: 'gemini-3.5-flash-lite',
  GEMINI_EMBEDDING_MODEL: 'gemini-embedding-2',
  EMBEDDING_DIMENSIONS: 768,
};

describe('HealthController', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns ok when Redis and Qdrant are reachable', async () => {
    const redis = { ping: vi.fn().mockResolvedValue('PONG') } as unknown as Redis;
    mockGetCollections.mockResolvedValue({ collections: [] });
    const res = { status: vi.fn() } as unknown as Response;

    const controller = new HealthController(baseEnv, redis);
    const body = await controller.check(res);

    expect(body.status).toBe('ok');
    expect(body.checks.redis.status).toBe('up');
    expect(body.checks.qdrant.status).toBe('up');
    expect(res.status).not.toHaveBeenCalled();
  });

  it('returns 503 degraded when Redis is unreachable', async () => {
    const redis = {
      ping: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
    } as unknown as Redis;
    mockGetCollections.mockResolvedValue({ collections: [] });
    const res = { status: vi.fn() } as unknown as Response;

    const controller = new HealthController(baseEnv, redis);
    const body = await controller.check(res);

    expect(body.status).toBe('degraded');
    expect(body.checks.redis.status).toBe('down');
    expect(body.checks.qdrant.status).toBe('up');
    expect(res.status).toHaveBeenCalledWith(HttpStatus.SERVICE_UNAVAILABLE);
  });
});
