import { describe, expect, it } from 'vitest';
import { l2Normalize } from '../src/ai/gemini.service.js';
import {
  buildBm25SparseVector,
  tokenizeCodeAndText,
} from '../src/qdrant/bm25.js';
import { deterministicPointId } from '../src/qdrant/point-id.js';

describe('BM25 tokenizer, deterministic IDs, and L2 normalization', () => {
  it('splits camelCase and snake_case identifiers and drops stopwords', () => {
    const tokens = tokenizeCodeAndText(
      'const matchTeamsForUser = async () => use_bullmq_queue(the, qdrant);',
    );
    expect(tokens).toContain('match');
    expect(tokens).toContain('teams');
    expect(tokens).toContain('bullmq');
    expect(tokens).toContain('qdrant');
    expect(tokens).not.toContain('const');
    expect(tokens).not.toContain('the');
  });

  it('produces aligned sparse BM25 indices and positive weights', () => {
    const vec = buildBm25SparseVector('NestJS BullMQ Redis Qdrant BullMQ');
    expect(vec.indices.length).toBeGreaterThan(0);
    expect(vec.indices.length).toBe(vec.values.length);
    expect(vec.values.every((v) => v > 0)).toBe(true);
  });

  it('generates identical UUIDs for repeated keys (idempotency)', () => {
    const id1 = deterministicPointId('chunk:u1:loop:src/main.ts:0');
    const id2 = deterministicPointId('chunk:u1:loop:src/main.ts:0');
    const id3 = deterministicPointId('chunk:u1:loop:src/main.ts:1');

    expect(id1).toBe(id2);
    expect(id1).not.toBe(id3);
    expect(id1).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it('L2-normalizes vectors to unit length', () => {
    const norm = l2Normalize([3, 4]);
    const length = Math.sqrt(norm[0] ** 2 + norm[1] ** 2);
    expect(length).toBeCloseTo(1.0, 6);
  });
});
