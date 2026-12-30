import { createHash } from 'node:crypto';

// Deterministic UUID v5 so re-ingesting the same chunk overwrites instead of duplicating.
export function deterministicPointId(key: string): string {
  const hash = createHash('sha1').update(`loop-qdrant:${key}`).digest();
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
