import { Inject, Injectable, Logger } from '@nestjs/common';
import { createClient } from '@supabase/supabase-js';
import { GeminiService } from '../ai/gemini.service.js';
import { APP_ENV, type AppEnv } from '../config/env.js';
import { buildBm25SparseVector } from '../qdrant/bm25.js';
import { QdrantService, TEAMS_COLLECTION } from '../qdrant/qdrant.service.js';
import { SupabaseService } from '../supabase/supabase.service.js';

export interface MatchedTeam {
  id: string;
  project_name: string;
  project_description: string;
  required_skills: string;
  required_college: string;
  max_capacity: number;
  gender_requirement: string;
  hackathon_url: string;
  founder_github: string | null;
  founder_college: string | null;
  match_score: number;
}

export interface MatchResponse {
  engine: 'qdrant_hybrid' | 'pgvector_fallback';
  matches: MatchedTeam[];
}

export function buildUserQueryText(profile: {
  ai_assessment?: string | null;
  ai_primary_stack?: string | null;
  ai_weekend_build?: string | null;
}): string {
  return [
    profile.ai_assessment ? `Assessment: ${profile.ai_assessment}` : '',
    profile.ai_primary_stack ? `Stack: ${profile.ai_primary_stack}` : '',
    profile.ai_weekend_build ? `Capability: ${profile.ai_weekend_build}` : '',
  ]
    .filter(Boolean)
    .join('\n')
    .trim();
}

/**
 * Deterministic token-aware overlap between team required_skills and a
 * developer's primary stack. Returns [0, 1].
 */
export function computeSkillOverlap(
  requiredSkills: string,
  userStack: string,
): number {
  const req = requiredSkills
    .toLowerCase()
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (req.length === 0) return 1.0;

  const stackLower = userStack.toLowerCase();
  if (!stackLower.trim()) return 0.0;

  const stackTokens = new Set(
    stackLower
      .split(/[,/|\s]+/)
      .map((s) => s.trim())
      .filter(Boolean),
  );

  let hits = 0;
  for (const skill of req) {
    if (stackTokens.has(skill) || stackLower.includes(skill)) {
      hits++;
    }
  }
  return hits / req.length;
}

/**
 * Hybrid team matching using Qdrant (`dense` + `bm25` fused via RRF),
 * preserving every filter from Supabase's `match_teams_for_user`:
 *   1. is_active = true
 *   2. founder_id != userId
 *   3. team_id NOT IN already-swiped team IDs
 * Falls back to Supabase `match_teams_for_user` (pgvector) if Qdrant is down.
 */
@Injectable()
export class MatchingService {
  private readonly logger = new Logger(MatchingService.name);

  constructor(
    @Inject(APP_ENV) private readonly env: AppEnv,
    @Inject(SupabaseService) private readonly supabase: SupabaseService,
    @Inject(GeminiService) private readonly gemini: GeminiService,
    @Inject(QdrantService) private readonly qdrant: QdrantService,
  ) {}

  buildTeamFilter(userId: string, swipedTeamIds: string[]) {
    const mustNot: Array<Record<string, unknown>> = [
      { key: 'founder_id', match: { value: userId } },
    ];
    if (swipedTeamIds.length > 0) {
      mustNot.push({ key: 'team_id', match: { any: swipedTeamIds } });
    }
    return {
      must: [{ key: 'is_active', match: { value: true } }],
      must_not: mustNot,
    };
  }

  async findMatchingTeams(params: {
    userId: string;
    limit: number;
    callerJwt?: string;
    supabaseAnonKey?: string;
  }): Promise<MatchResponse> {
    const limit = Math.min(Math.max(Math.floor(params.limit || 10), 1), 50);

    try {
      const { data: user, error: userErr } = await this.supabase.admin
        .from('users')
        .select('ai_assessment, ai_primary_stack, ai_weekend_build')
        .eq('id', params.userId)
        .maybeSingle();

      if (userErr) throw userErr;
      if (!user || !user.ai_primary_stack?.trim()) {
        return { engine: 'qdrant_hybrid', matches: [] };
      }

      const { data: swipes, error: swipeErr } = await this.supabase.admin
        .from('swipes')
        .select('team_id')
        .eq('swiper_id', params.userId);

      if (swipeErr) throw swipeErr;
      const swipedTeamIds = (swipes ?? []).map((s) => s.team_id as string);

      const queryText = buildUserQueryText(user);
      const [dense] = await this.gemini.embedBatch([queryText]);
      const bm25 = buildBm25SparseVector(queryText);
      const filter = this.buildTeamFilter(params.userId, swipedTeamIds);

      await this.qdrant.ensureCollections();
      const response = await this.qdrant.client.query(TEAMS_COLLECTION, {
        prefetch: [
          {
            query: dense,
            using: 'dense',
            limit: 50,
            filter,
          },
          {
            query: bm25,
            using: 'bm25',
            limit: 50,
            filter,
          },
        ],
        query: { fusion: 'rrf' },
        limit,
        with_payload: true,
      });

      const matches: MatchedTeam[] = response.points.map((pt) => {
        const p = (pt.payload ?? {}) as Record<string, unknown>;
        return {
          id: String(p.team_id ?? pt.id),
          project_name: String(p.project_name ?? ''),
          project_description: String(p.project_description ?? ''),
          required_skills: String(p.required_skills ?? ''),
          required_college: String(p.required_college ?? 'Any'),
          max_capacity: Number(p.max_capacity ?? 4),
          gender_requirement: String(p.gender_requirement ?? 'Any'),
          hackathon_url: String(p.hackathon_url ?? ''),
          founder_github: (p.founder_github as string | null) ?? null,
          founder_college: (p.founder_college as string | null) ?? null,
          match_score: Number((pt.score ?? 0).toFixed(4)),
        };
      });

      return { engine: 'qdrant_hybrid', matches };
    } catch (error) {
      this.logger.warn(
        `Qdrant hybrid matching failed; falling back to pgvector: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      const fallbackMatches = await this.fallbackPgvector(
        params.userId,
        limit,
        params.callerJwt,
        params.supabaseAnonKey,
      );
      return { engine: 'pgvector_fallback', matches: fallbackMatches };
    }
  }

  private async fallbackPgvector(
    userId: string,
    limit: number,
    callerJwt?: string,
    supabaseAnonKey?: string,
  ): Promise<MatchedTeam[]> {
    // Forward the caller's JWT when available so Phase 0's auth.uid() guard passes.
    if (callerJwt && supabaseAnonKey) {
      const userClient = createClient(this.env.SUPABASE_URL, supabaseAnonKey, {
        auth: { persistSession: false, autoRefreshToken: false },
        global: { headers: { Authorization: `Bearer ${callerJwt}` } },
      });
      const { data, error } = await userClient.rpc('match_teams_for_user', {
        current_user_id: userId,
        match_count: limit,
      });
      if (error) throw error;
      return (data ?? []) as MatchedTeam[];
    }

    throw new Error('pgvector fallback unavailable without caller JWT');
  }
}
