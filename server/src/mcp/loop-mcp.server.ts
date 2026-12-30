import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { LoopToolsService } from './loop-tools.service.js';

export const LOOP_MCP_TOOL_NAMES = [
  'search_developer_evidence',
  'get_team',
  'find_matching_teams',
] as const;

export interface McpCallerContext {
  callerId: string;
  callerJwt?: string;
  supabaseAnonKey?: string;
}

/**
 * Builds an MCP v2 (`@modelcontextprotocol/server`) server bound to a single
 * authenticated caller. None of the 3 tools accept a caller/user/founder ID
 * argument — identity comes strictly from `context.callerId` (auth token).
 * All tools are marked read-only with destructiveHint: false.
 */
export function createLoopMcpServer(
  tools: LoopToolsService,
  context: McpCallerContext,
): McpServer {
  const server = new McpServer({
    name: 'loop-mcp-server',
    version: '1.0.0',
  });

  server.registerTool(
    'get_team',
    {
      title: 'Get Team',
      description:
        'Read-only lookup of a hackathon team description, required skills, and metadata.',
      inputSchema: z.object({
        teamId: z.uuid().describe('UUID of the team to inspect'),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
      },
    },
    async ({ teamId }) => {
      try {
        const team = await tools.getTeam(context.callerId, { teamId });
        return {
          content: [{ type: 'text', text: JSON.stringify(team, null, 2) }],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: error instanceof Error ? error.message : 'Failed to load team',
            },
          ],
        };
      }
    },
  );

  server.registerTool(
    'search_developer_evidence',
    {
      title: 'Search Developer Evidence',
      description:
        'Search code chunks for an applicant who applied to your team. Only accessible by the team founder.',
      inputSchema: z.object({
        teamId: z.uuid().describe('UUID of your team that the developer applied to'),
        applicantId: z.uuid().describe('UUID of the applicant'),
        query: z.string().min(2).max(200).describe('Skill or technical concept to search'),
        limit: z.number().int().min(1).max(10).optional().describe('Max chunks to return (default 3)'),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
      },
    },
    async ({ teamId, applicantId, query, limit }) => {
      try {
        const result = await tools.searchDeveloperEvidence(context.callerId, {
          teamId,
          applicantId,
          query,
          limit,
        });
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text:
                error instanceof Error
                  ? error.message
                  : 'Evidence lookup denied or failed',
            },
          ],
        };
      }
    },
  );

  server.registerTool(
    'find_matching_teams',
    {
      title: 'Find Matching Teams',
      description:
        'Find active hackathon teams matched to the currently authenticated developer.',
      inputSchema: z.object({
        limit: z.number().int().min(1).max(50).optional().describe('Max teams to return (default 10)'),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
      },
    },
    async ({ limit }) => {
      try {
        const result = await tools.findMatchingTeams(context.callerId, {
          limit,
          callerJwt: context.callerJwt,
          supabaseAnonKey: context.supabaseAnonKey,
        });
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text:
                error instanceof Error ? error.message : 'Matching lookup failed',
            },
          ],
        };
      }
    },
  );

  return server;
}
