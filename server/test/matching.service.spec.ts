import { describe, expect, it, vi } from 'vitest';
import type { GeminiService } from '../src/ai/gemini.service.js';
import type { AppEnv } from '../src/config/env.js';
import {
  computeSkillOverlap,
  MatchingService,
} from '../src/matching/matching.service.js';
import type { QdrantService } from '../src/qdrant/qdrant.service.js';
import type { SupabaseService } from '../src/supabase/supabase.service.js';

const env: AppEnv = {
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
};

describe('MatchingService', () => {
  it('builds filters matching match_teams_for_user (active, not own team, not swiped)', () => {
    const service = new MatchingService(
      env,
      {} as SupabaseService,
      {} as GeminiService,
      {} as QdrantService,
    );

    const filter = service.buildTeamFilter('user-1', ['team-a', 'team-b']);
    expect(filter).toEqual({
      must: [{ key: 'is_active', match: { value: true } }],
      must_not: [
        { key: 'founder_id', match: { value: 'user-1' } },
        { key: 'team_id', match: { any: ['team-a', 'team-b'] } },
      ],
    });
  });

  it('returns empty matches when developer profile has no primary stack yet', async () => {
    const maybeSingle = vi.fn().mockResolvedValue({
      data: { ai_assessment: null, ai_primary_stack: null, ai_weekend_build: null },
      error: null,
    });
    const eq = vi.fn().mockReturnValue({ maybeSingle });
    const select = vi.fn().mockReturnValue({ eq });
    const supabase = {
      admin: { from: vi.fn().mockReturnValue({ select }) },
    } as unknown as SupabaseService;

    const embedBatch = vi.fn();
    const service = new MatchingService(
      env,
      supabase,
      { embedBatch } as unknown as GeminiService,
      {} as QdrantService,
    );

    const res = await service.findMatchingTeams({
      userId: 'user-1',
      limit: 10,
    });
    expect(res).toEqual({ engine: 'qdrant_hybrid', matches: [] });
    expect(embedBatch).not.toHaveBeenCalled();
  });

  it('executes hybrid RRF query with prefetch for dense and bm25', async () => {
    const maybeSingle = vi.fn().mockResolvedValue({
      data: {
        ai_assessment: 'Backend engineer using NestJS and BullMQ.',
        ai_primary_stack: 'TypeScript, NestJS, Redis, PostgreSQL',
        ai_weekend_build: 'Production API with queues and rate limits.',
      },
      error: null,
    });
    const eqSwipes = vi.fn().mockResolvedValue({
      data: [{ team_id: 'team-swiped' }],
      error: null,
    });
    const from = vi.fn((table: string) =>
      table === 'users'
        ? { select: () => ({ eq: () => ({ maybeSingle }) }) }
        : { select: () => ({ eq: eqSwipes }) },
    );

    const query = vi.fn().mockResolvedValue({
      points: [
        {
          id: 'pt-1',
          score: 0.75,
          payload: {
            team_id: 'team-1',
            project_name: 'QueueOps',
            project_description: 'Async job orchestration',
            required_skills: 'NestJS, Redis',
            required_college: 'Any',
            max_capacity: 4,
            gender_requirement: 'Any',
            hackathon_url: 'https://example.com',
            founder_github: 'alice',
            founder_college: 'NSUT',
          },
        },
      ],
    });

    const service = new MatchingService(
      env,
      { admin: { from } } as unknown as SupabaseService,
      { embedBatch: vi.fn().mockResolvedValue([[1, 0]]) } as unknown as GeminiService,
      { ensureCollections: vi.fn(), client: { query } } as unknown as QdrantService,
    );

    const res = await service.findMatchingTeams({ userId: 'user-1', limit: 5 });
    expect(res.engine).toBe('qdrant_hybrid');
    expect(res.matches).toHaveLength(1);
    expect(res.matches[0].id).toBe('team-1');
    expect(query).toHaveBeenCalledWith(
      'teams',
      expect.objectContaining({
        query: { fusion: 'rrf' },
        limit: 5,
      }),
    );
  });

  it('computes skill overlap accurately', () => {
    expect(
      computeSkillOverlap('NestJS, Redis, PostgreSQL', 'TypeScript, NestJS, Redis'),
    ).toBeCloseTo(2 / 3, 4);
    expect(computeSkillOverlap('Rust, Solidity', 'React, CSS')).toBe(0);
  });
});
