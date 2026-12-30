import { Inject, Injectable } from '@nestjs/common';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { Redis } from 'ioredis';
import { APP_ENV, type AppEnv } from '../config/env.js';
import { REDIS_CLIENT } from '../redis/redis.module.js';

const KEY_PREFIX = 'byok:';
const TTL_SECONDS = 300; // 5 minutes max lifetime

/**
 * Ephemeral encrypted envelope for user-supplied Gemini API keys (BYOK).
 * Keys are encrypted with AES-256-GCM and stored in a short-TTL Redis entry
 * that is deleted as soon as the worker reads it. Plaintext keys NEVER enter
 * BullMQ job payloads, Supabase tables, or logs.
 */
@Injectable()
export class ByokVaultService {
  constructor(
    @Inject(APP_ENV) private readonly env: AppEnv,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  private getEncryptionKey(): Buffer {
    if (!this.env.BYOK_ENCRYPTION_KEY) {
      throw new Error(
        'BYOK_ENCRYPTION_KEY must be configured (64 hex chars) to accept custom Gemini keys',
      );
    }
    return Buffer.from(this.env.BYOK_ENCRYPTION_KEY, 'hex');
  }

  encrypt(plaintext: string): string {
    const key = this.getEncryptionKey();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([
      cipher.update(plaintext, 'utf8'),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    return `${iv.toString('hex')}.${tag.toString('hex')}.${ciphertext.toString('hex')}`;
  }

  decrypt(envelope: string): string {
    const parts = envelope.split('.');
    if (parts.length !== 3) {
      throw new Error('Malformed BYOK envelope');
    }
    const [ivHex, tagHex, dataHex] = parts;
    const key = this.getEncryptionKey();
    const decipher = createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(ivHex, 'hex'),
    );
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(dataHex, 'hex')),
      decipher.final(),
    ]);
    return plaintext.toString('utf8');
  }

  async storeForJob(jobId: string, apiKey: string): Promise<void> {
    const envelope = this.encrypt(apiKey);
    await this.redis.set(`${KEY_PREFIX}${jobId}`, envelope, 'EX', TTL_SECONDS);
  }

  async consumeForJob(jobId: string): Promise<string | undefined> {
    const redisKey = `${KEY_PREFIX}${jobId}`;
    const envelope = await this.redis.get(redisKey);
    if (!envelope) return undefined;
    await this.redis.del(redisKey);
    return this.decrypt(envelope);
  }

  async deleteForJob(jobId: string): Promise<void> {
    await this.redis.del(`${KEY_PREFIX}${jobId}`);
  }
}
