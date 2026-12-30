import { createHash } from 'node:crypto';

/**
 * Produces a deterministic UUID-shaped ID (RFC 4122 v5 style) from any key.
 * Re-ingesting the exact same chunk or team always produces the exact same
 * Qdrant point ID, so upserts overwrite instead of creating duplicates.
 */
export function deterministicPointId(key: string): string {
  const hash = createHash('sha1').update(`loop-qdrant:${key}`).digest();
  // Set version 5 (0101) and RFC 4122 variant (10xx).
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;

  const hex = hash.subarray(0, 16).toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join('-');
}
