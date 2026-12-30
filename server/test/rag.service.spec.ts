import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { GeminiService } from '../src/ai/gemini.service.js';
import type { EvidenceService } from '../src/rag/evidence.service.js';
import { RagService } from '../src/rag/rag.service.js';
import type { SupabaseService } from '../src/supabase/supabase.service.js';

function makeSupabase(
  teamRow: Record<string, unknown> | null,
  swipeRow: Record<string, unknown> | null,
) {
  return {
    admin: {
      from: (table: string) =>
        table === 'teams'
          ? {
              select: () => ({
                eq: () => ({
                  maybeSingle: async () => ({ data: teamRow, error: null }),
                }),
              }),
            }
          : {
              select: () => ({
                eq: () => ({
                  eq: () => ({
                    maybeSingle: async () => ({ data: swipeRow, error: null }),
                  }),
                }),
              }),
            },
    },
  } as unknown as SupabaseService;
}

describe('RagService authorization', () => {
  it('throws 404 if team does not exist', async () => {
    const rag = new RagService(
      makeSupabase(null, null),
      {} as EvidenceService,
      {} as GeminiService,
    );
    await expect(
      rag.assertFounderCanInspectApplicant({
        founderId: 'founder-1',
        teamId: 'team-1',
        applicantId: 'app-1',
      }),
    ).rejects.toThrow(NotFoundException);
  });

  it('rejects non-founders with 403', async () => {
    const rag = new RagService(
      makeSupabase({ id: 'team-1', founder_id: 'real-founder' }, null),
      {} as EvidenceService,
      {} as GeminiService,
    );
    await expect(
      rag.assertFounderCanInspectApplicant({
        founderId: 'snoopy-user',
        teamId: 'team-1',
        applicantId: 'app-1',
      }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('rejects founders inspecting a developer who did NOT apply (or swiped left)', async () => {
    const ragNoSwipe = new RagService(
      makeSupabase({ id: 'team-1', founder_id: 'founder-1' }, null),
      {} as EvidenceService,
      {} as GeminiService,
    );
    await expect(
      ragNoSwipe.assertFounderCanInspectApplicant({
        founderId: 'founder-1',
        teamId: 'team-1',
        applicantId: 'non-applicant',
      }),
    ).rejects.toThrow(ForbiddenException);

    const ragLeftSwipe = new RagService(
      makeSupabase(
        { id: 'team-1', founder_id: 'founder-1' },
        { id: 's-1', direction: 'left', status: 'rejected' },
      ),
      {} as EvidenceService,
      {} as GeminiService,
    );
    await expect(
      ragLeftSwipe.assertFounderCanInspectApplicant({
        founderId: 'founder-1',
        teamId: 'team-1',
        applicantId: 'passed-user',
      }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('runs grounded review when caller is founder and applicant swiped right', async () => {
    const retrieveEvidenceBySkills = vi.fn().mockResolvedValue({
      evidenceGroups: [
        {
          skill: 'NestJS',
          chunks: [
            {
              citation: 'App/src/app.module.ts',
              repo: 'App',
              path: 'src/app.module.ts',
              commitSha: '1234567',
              language: 'typescript',
              content: '@Module({}) export class AppModule {}',
              score: 0.9,
            },
          ],
        },
        { skill: 'Solidity', chunks: [] },
      ],
      allowedCitations: new Set(['App/src/app.module.ts']),
    });

    const generateJson = vi.fn().mockResolvedValue({
      summary: 'Strong TypeScript NestJS evidence; no Solidity evidence found.',
      skills: [
        {
          skill: 'NestJS',
          status: 'supported',
          evidence_summary: 'Defines NestJS root module.',
          citations: ['App/src/app.module.ts'],
        },
        {
          skill: 'Solidity',
          status: 'no_evidence',
          evidence_summary: 'no evidence found',
          citations: [],
        },
      ],
      gaps: ['Solidity: no evidence found'],
      questions_to_ask: ['Have you written smart contracts before?'],
    });

    const rag = new RagService(
      makeSupabase(
        {
          id: 'team-1',
          founder_id: 'founder-1',
          project_name: 'ChainAPI',
          project_description: 'API + contracts',
          required_skills: 'NestJS, Solidity',
        },
        { id: 's-1', direction: 'right', status: 'pending' },
      ),
      { retrieveEvidenceBySkills } as unknown as EvidenceService,
      { generateJson, textModel: 'gemini-3.5-flash-lite' } as unknown as GeminiService,
    );

    const out = await rag.generateApplicationReview({
      founderId: 'founder-1',
      teamId: 'team-1',
      applicantId: 'app-1',
    });

    expect(out.retrievedChunksCount).toBe(1);
    expect(out.review.skills[0].citations).toEqual(['App/src/app.module.ts']);
    expect(out.review.skills[1].evidence_summary).toBe('no evidence found');
  });
});
