import { describe, expect, it } from 'vitest';
import { chunkText } from '../src/ingestion/chunker.js';

describe('chunkText', () => {
  it('returns empty array for blank content', () => {
    expect(chunkText('   \n\n  ')).toEqual([]);
  });

  it('keeps short files as a single chunk', () => {
    const chunks = chunkText('export function add(a: number, b: number) { return a + b; }');
    expect(chunks).toHaveLength(1);
    expect(chunks[0].index).toBe(0);
  });

  it('splits long text into overlapping chunks capped by maxChunks', () => {
    const para = 'NestJS BullMQ worker processes background jobs reliably.\n\n';
    const longText = para.repeat(120);
    const chunks = chunkText(longText, {
      chunkSize: 500,
      overlap: 80,
      maxChunks: 4,
    });

    expect(chunks).toHaveLength(4);
    expect(chunks.map((c) => c.index)).toEqual([0, 1, 2, 3]);
    expect(chunks.every((c) => c.content.length > 50)).toBe(true);
  });
});
