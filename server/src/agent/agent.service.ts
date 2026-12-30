import { Inject, Injectable } from '@nestjs/common';
import { GeminiService } from '../ai/gemini.service.js';
import { LoopToolsService } from '../mcp/loop-tools.service.js';
import { buildReviewAgentGraph } from './review-agent.graph.js';

export const DEFAULT_MAX_TOOL_CALLS = 6;

@Injectable()
export class AgentService {
  private readonly graph;

  constructor(
    @Inject(LoopToolsService) tools: LoopToolsService,
    @Inject(GeminiService) private readonly gemini: GeminiService,
  ) {
    this.graph = buildReviewAgentGraph({ tools, gemini });
  }

  async runApplicationReview(params: {
    founderId: string;
    teamId: string;
    applicantId: string;
    maxToolCalls?: number;
    collectionName?: string;
  }) {
    const startedAt = performance.now();
    const maxToolCalls = Math.min(
      Math.max(params.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS, 1),
      10,
    );

    const finalState = await this.graph.invoke({
      founderId: params.founderId,
      teamId: params.teamId,
      applicantId: params.applicantId,
      collectionName: params.collectionName,
      maxToolCalls,
      toolCallsUsed: 0,
      team: null,
      requiredSkills: [],
      pendingSkillIndex: 0,
      evidenceGroups: [],
      rawReview: null,
      verifiedReview: null,
      usage: {
        promptTokens: 0,
        completionTokens: 0,
        thinkingTokens: 0,
        totalTokens: 0,
      },
      estimatedCostUsd: 0,
      trace: [],
    });

    return {
      teamId: params.teamId,
      applicantId: params.applicantId,
      model: this.gemini.textModel,
      decision: 'founder_decides' as const,
      toolCallsUsed: finalState.toolCallsUsed,
      maxToolCalls,
      totalDurationMs: Number((performance.now() - startedAt).toFixed(1)),
      tokenUsage: finalState.usage,
      estimatedCostUsd: finalState.estimatedCostUsd,
      review: finalState.verifiedReview,
      trace: finalState.trace,
    };
  }
}
