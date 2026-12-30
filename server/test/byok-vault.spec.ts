import { randomBytes } from 'node:crypto';
import type { Redis } from 'ioredis';
import { describe, expect, it, vi } from 'vitest';
import type { AppEnv } from '../src/config/env.js';
import { ByokVaultService } from '../src/security/byok-vault.service.js';

function makeEnv(): AppEnv {
  return {
    NODE_ENV: 'test',
    PORT: 3000,
    ENABLE_WORKER: false,
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'test-key',
    REDIS_URL: 'redis://localhost:6379',
    QDRANT_URL: 'http://localhost:6333',
    CORS_ORIGINS: '',
    GEMINI_TEXT_MODEL: 'gemini-3.5-flash-lite',
    GEMINI_EMBEDDING_MODEL: 'gemini-embedding-2',
    EMBEDDING_DIMENSIONS: 768,
    BYOK_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  };
}

describe('ByokVaultService', () => {
  it('encrypts and decrypts a Gemini key with AES-256-GCM without storing plaintext', async () => {
    const store = new Map<string, string>();
    const redis = {
      set: vi.fn(async (k: string, v: string) => {
        store.set(k, v);
        return 'OK';
      }),
      get: vi.fn(async (k: string) => store.get(k) ?? null),
      del: vi.fn(async (k: string) => {
        store.delete(k);
        return 1;
      }),
    } as unknown as Redis;

    const vault = new ByokVaultService(makeEnv(), redis);
    const fakeKey = 'user-custom-gemini-key-example';

    await vault.storeForJob('job-123', fakeKey);
    const stored = store.get('byok:job-123');
    expect(stored).toBeDefined();
    expect(stored).not.toContain(fakeKey);

    const consumed = await vault.consumeForJob('job-123');
    expect(consumed).toBe(fakeKey);
    // Must be deleted immediately after worker reads it.
    expect(store.has('byok:job-123')).toBe(false);
  });

  it('rejects tampered ciphertexts', () => {
    const vault = new ByokVaultService(makeEnv(), {} as Redis);
    const envelope = vault.encrypt('secret-value');
    const [iv, tag, data] = envelope.split('.');
    const tampered = `${iv}.${tag}.${data.slice(0, -2)}00`;

    expect(() => vault.decrypt(tampered)).toThrow();
  });
});
