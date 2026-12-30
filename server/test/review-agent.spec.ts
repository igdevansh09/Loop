import { describe, expect, it, vi } from 'vitest';
import { AgentService } from '../src/agent/agent.service.js';
import type { GeminiService } from '../src/ai/gemini.service.js';
import type { LoopToolsService } from '../src/mcp/loop-tools.service.js';

describe('LangGraph Review Agent', () => {
  it('enforces maxToolCalls hard limit even when a team lists many skills', async () => {
    const getTeam = vi.fn().mockResolvedValue({
      id: 'team-1',
      founder_id: 'founder-1',
      project_name: 'MegaStack',
      project_description: 'Many skills',
      required_skills: 'S1, S2, S3, S4, S5, S6, S7, S8',
      required_college: 'Any',
      gender_requirement: 'Any',
      max_capacity: 4,
      hackathon_url: 'https://example.com',
      is_active: true,
      isCallerFounder: true,
    });
    const searchDeveloperEvidence = vi.fn().mockResolvedValue({
      chunks: [
        {
          citation: 'Repo/src/a.ts',
          repo: 'Repo',
          path: 'src/a.ts',
          commitSha: '1234567',
          language: 'typescript',
          content: 'code',
          score: 0.9,
        },
      ],
    });
    const generateJsonWithUsage = vi.fn().mockResolvedValue({
      data: {
        summary: 'Limited to budget.',
        skills: [
          {
            skill: 'S1',
            status: 'supported',
            evidence_summary: 'Found code.',
            citations: ['Repo/src/a.ts'],
          },
        ],
        gaps: [],
        questions_to_ask: ['Tell me about your stack.'],
      },
      usage: {
        promptTokens: 500,
        completionTokens: 150,
        thinkingTokens: 50,
        totalTokens: 700,
      },
    });

    const service = new AgentService(
      { getTeam, searchDeveloperEvidence } as unknown as LoopToolsService,
      {
        generateJsonWithUsage,
        textModel: 'gemini-3.5-flash-lite',
      } as unknown as GeminiService,
    );

    const result = await service.runApplicationReview({
      founderId: 'founder-1',
      teamId: 'team-1',
      applicantId: 'app-1',
      maxToolCalls: 3, // 1 get_team + max 2 evidence searches!
    });

    expect(result.decision).toBe('founder_decides');
    expect(result.toolCallsUsed).toBe(3);
    expect(getTeam).toHaveBeenCalledTimes(1);
    expect(searchDeveloperEvidence).toHaveBeenCalledTimes(2);
    expect(result.tokenUsage.totalTokens).toBe(700);
    expect(result.estimatedCostUsd).toBeGreaterThan(0);
    expect(result.trace.length).toBeGreaterThanOrEqual(5);
    // Unchecked skills filled deterministically as no_evidence.
    expect(result.review?.skills).toHaveLength(8);
  });

  it('rejects non-founders before searching evidence', async () => {
    const getTeam = vi.fn().mockResolvedValue({
      id: 'team-1',
      founder_id: 'real-founder',
      project_name: 'Private',
      isCallerFounder: false,
    });
    const searchDeveloperEvidence = vi.fn();

    const service = new AgentService(
      { getTeam, searchDeveloperEvidence } as unknown as LoopToolsService,
      { textModel: 'gemini-3.5-flash-lite' } as unknown as GeminiService,
    );

    await expect(
      service.runApplicationReview({
        founderId: 'not-the-founder',
        teamId: 'team-1',
        applicantId: 'app-1',
      }),
    ).rejects.toThrow('Only the team founder can run the review agent');
    expect(searchDeveloperEvidence).not.toHaveBeenCalled();
  });
});
