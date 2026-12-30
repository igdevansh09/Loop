import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { MatchingService } from '../src/matching/matching.service.js';
import {
  createLoopMcpServer,
  LOOP_MCP_TOOL_NAMES,
} from '../src/mcp/loop-mcp.server.js';
import { LoopToolsService } from '../src/mcp/loop-tools.service.js';
import type { EvidenceService } from '../src/rag/evidence.service.js';
import type { RagService } from '../src/rag/rag.service.js';
import type { SupabaseService } from '../src/supabase/supabase.service.js';

describe('MCP v2 tools', () => {
  it('registers exactly the 3 read-only tools (no accept/reject/write tools)', () => {
    expect([...LOOP_MCP_TOOL_NAMES]).toEqual([
      'search_developer_evidence',
      'get_team',
      'find_matching_teams',
    ]);

    const server = createLoopMcpServer({} as LoopToolsService, {
      callerId: 'user-1',
    });
    expect(server).toBeDefined();
  });

  it('always binds findMatchingTeams to authenticated callerId', async () => {
    const findMatchingTeams = vi
      .fn()
      .mockResolvedValue({ engine: 'qdrant_hybrid', matches: [] });

    const tools = new LoopToolsService(
      {} as SupabaseService,
      {} as EvidenceService,
      { findMatchingTeams } as unknown as MatchingService,
      {} as RagService,
    );

    await tools.findMatchingTeams('auth-user-99', { limit: 5 });
    expect(findMatchingTeams).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'auth-user-99', limit: 5 }),
    );
  });

  it('blocks searchDeveloperEvidence when founder authz check fails', async () => {
    const assertFounderCanInspectApplicant = vi
      .fn()
      .mockRejectedValue(new ForbiddenException('Not your team'));
    const searchDeveloperEvidence = vi.fn();

    const tools = new LoopToolsService(
      {} as SupabaseService,
      { searchDeveloperEvidence } as unknown as EvidenceService,
      {} as MatchingService,
      { assertFounderCanInspectApplicant } as unknown as RagService,
    );

    await expect(
      tools.searchDeveloperEvidence('snoopy-user', {
        teamId: 'team-1',
        applicantId: 'app-1',
        query: 'NestJS',
      }),
    ).rejects.toThrow(ForbiddenException);
    expect(searchDeveloperEvidence).not.toHaveBeenCalled();
  });

  it('hides inactive teams from non-founders in getTeam', async () => {
    const supabase = {
      admin: {
        from: () => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: {
                  id: 'team-1',
                  founder_id: 'founder-real',
                  project_name: 'Secret',
                  project_description: 'Closed',
                  required_skills: 'Rust',
                  is_active: false,
                },
                error: null,
              }),
            }),
          }),
        }),
      },
    } as unknown as SupabaseService;

    const tools = new LoopToolsService(
      supabase,
      {} as EvidenceService,
      {} as MatchingService,
      {} as RagService,
    );

    await expect(
      tools.getTeam('other-user', { teamId: 'team-1' }),
    ).rejects.toThrow(NotFoundException);
  });
});
