import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import {
  estimateGenerationCostUsd,
  type GeminiService,
  type TokenUsage,
} from '../ai/gemini.service.js';
import type { LoopToolsService, SafeTeamView } from '../mcp/loop-tools.service.js';
import {
  buildGroundedReviewPrompt,
  rawApplicationReviewSchema,
  verifyAndSanitizeReview,
  type RawApplicationReview,
  type SkillEvidenceGroup,
  type VerifiedApplicationReview,
} from '../rag/citation-guard.js';

export interface TraceSpan {
  step: number;
  node: string;
  tool?: string;
  durationMs: number;
  status: 'ok' | 'skipped' | 'stopped_limit';
  summary: string;
}

const ZERO_USAGE: TokenUsage = {
  promptTokens: 0,
  completionTokens: 0,
  thinkingTokens: 0,
  totalTokens: 0,
};

const ReviewAgentState = Annotation.Root({
  founderId: Annotation<string>,
  teamId: Annotation<string>,
  applicantId: Annotation<string>,
  collectionName: Annotation<string | undefined>,
  maxToolCalls: Annotation<number>,
  toolCallsUsed: Annotation<number>,
  team: Annotation<SafeTeamView | null>,
  requiredSkills: Annotation<string[]>,
  pendingSkillIndex: Annotation<number>,
  evidenceGroups: Annotation<SkillEvidenceGroup[]>({
    reducer: (left, right) => left.concat(right),
    default: () => [],
  }),
  rawReview: Annotation<RawApplicationReview | null>,
  verifiedReview: Annotation<VerifiedApplicationReview | null>,
  usage: Annotation<TokenUsage>,
  estimatedCostUsd: Annotation<number>,
  trace: Annotation<TraceSpan[]>({
    reducer: (left, right) => left.concat(right),
    default: () => [],
  }),
});

export interface ReviewAgentDeps {
  tools: LoopToolsService;
  gemini: GeminiService;
}

/**
 * Builds the controlled, traced LangGraph.js application review agent.
 *
 * Graph topology:
 *   START -> load_team -> plan_skill_queries -> gather_evidence (loop, bounded by maxToolCalls)
 *         -> synthesize_review -> verify_citations -> END
 *
 * Guarantees:
 *   - Read-only tools only (never accepts or rejects an applicant).
 *   - Hard MAX_TOOL_CALLS limit enforced by conditional edge.
 *   - Every node appends a structured trace span.
 *   - Every claim passes Phase 4's deterministic citation guardrail.
 */
export function buildReviewAgentGraph(deps: ReviewAgentDeps) {
  const span = (
    step: number,
    node: string,
    startedAt: number,
    summary: string,
    opts?: { tool?: string; status?: TraceSpan['status'] },
  ): TraceSpan => ({
    step,
    node,
    tool: opts?.tool,
    durationMs: Number((performance.now() - startedAt).toFixed(1)),
    status: opts?.status ?? 'ok',
    summary,
  });

  const loadTeamNode = async (state: typeof ReviewAgentState.State) => {
    const t0 = performance.now();
    if (state.toolCallsUsed >= state.maxToolCalls) {
      throw new Error('Tool-call budget exhausted before loading team');
    }

    const team = await deps.tools.getTeam(state.founderId, {
      teamId: state.teamId,
    });
    if (!team.isCallerFounder) {
      throw new Error('Only the team founder can run the review agent');
    }

    return {
      team,
      toolCallsUsed: state.toolCallsUsed + 1,
      trace: [
        span(
          state.trace.length + 1,
          'load_team',
          t0,
          `Loaded team "${team.project_name}"`,
          { tool: 'get_team' },
        ),
      ],
    };
  };

  const planSkillQueriesNode = (state: typeof ReviewAgentState.State) => {
    const t0 = performance.now();
    const requiredSkills = String(state.team?.required_skills ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const remainingBudget = Math.max(0, state.maxToolCalls - state.toolCallsUsed);
    const willQueryCount = Math.min(requiredSkills.length, remainingBudget);

    return {
      requiredSkills,
      pendingSkillIndex: 0,
      trace: [
        span(
          state.trace.length + 1,
          'plan_skill_queries',
          t0,
          `Planned ${willQueryCount}/${requiredSkills.length} skill lookups (budget remaining: ${remainingBudget})`,
        ),
      ],
    };
  };

  const gatherEvidenceNode = async (state: typeof ReviewAgentState.State) => {
    const t0 = performance.now();
    const skill = state.requiredSkills[state.pendingSkillIndex];

    if (!skill) {
      return {
        pendingSkillIndex: state.pendingSkillIndex + 1,
        trace: [
          span(state.trace.length + 1, 'gather_evidence', t0, 'No skill left', {
            status: 'skipped',
          }),
        ],
      };
    }

    if (state.toolCallsUsed >= state.maxToolCalls) {
      return {
        pendingSkillIndex: state.requiredSkills.length,
        trace: [
          span(
            state.trace.length + 1,
            'gather_evidence',
            t0,
            `Stopped at tool-call limit (${state.maxToolCalls}) before "${skill}"`,
            { status: 'stopped_limit' },
          ),
        ],
      };
    }

    const { chunks } = await deps.tools.searchDeveloperEvidence(
      state.founderId,
      {
        teamId: state.teamId,
        applicantId: state.applicantId,
        query: `${skill} implementation code usage`,
        limit: 3,
        collectionName: state.collectionName,
      },
    );

    return {
      toolCallsUsed: state.toolCallsUsed + 1,
      pendingSkillIndex: state.pendingSkillIndex + 1,
      evidenceGroups: [{ skill, chunks }],
      trace: [
        span(
          state.trace.length + 1,
          'gather_evidence',
          t0,
          `Skill "${skill}" returned ${chunks.length} chunk(s)`,
          { tool: 'search_developer_evidence' },
        ),
      ],
    };
  };

  const shouldContinueGathering = (state: typeof ReviewAgentState.State) => {
    if (state.pendingSkillIndex >= state.requiredSkills.length) {
      return 'synthesize_review';
    }
    if (state.toolCallsUsed >= state.maxToolCalls) {
      return 'synthesize_review';
    }
    return 'gather_evidence';
  };

  const synthesizeReviewNode = async (state: typeof ReviewAgentState.State) => {
    const t0 = performance.now();
    const totalChunks = state.evidenceGroups.reduce(
      (sum, g) => sum + g.chunks.length,
      0,
    );

    if (totalChunks === 0) {
      const emptyReview: RawApplicationReview = {
        summary:
          'No indexed repository code chunks were found for this applicant.',
        skills: state.requiredSkills.map((skill) => ({
          skill,
          status: 'no_evidence',
          evidence_summary: 'no evidence found',
          citations: [],
        })),
        gaps: state.requiredSkills.map((s) => `${s}: no evidence found`),
        questions_to_ask: [
          'Could you share a repository demonstrating your experience with the required skills?',
        ],
      };
      return {
        rawReview: emptyReview,
        usage: ZERO_USAGE,
        estimatedCostUsd: 0,
        trace: [
          span(
            state.trace.length + 1,
            'synthesize_review',
            t0,
            'Skipped LLM call (0 evidence chunks retrieved)',
            { status: 'skipped' },
          ),
        ],
      };
    }

    const prompt = buildGroundedReviewPrompt({
      projectName: state.team?.project_name ?? '',
      projectDescription: state.team?.project_description ?? '',
      requiredSkills: state.requiredSkills,
      evidenceGroups: state.evidenceGroups,
    });

    const { data, usage } = await deps.gemini.generateJsonWithUsage(prompt);
    const parsed = rawApplicationReviewSchema.parse(data);
    const estimatedCostUsd = estimateGenerationCostUsd(usage);

    return {
      rawReview: parsed,
      usage,
      estimatedCostUsd,
      trace: [
        span(
          state.trace.length + 1,
          'synthesize_review',
          t0,
          `Synthesized review with ${usage.totalTokens} tokens (est. $${estimatedCostUsd})`,
        ),
      ],
    };
  };

  const verifyCitationsNode = (state: typeof ReviewAgentState.State) => {
    const t0 = performance.now();
    const allowedCitations = new Set<string>();
    for (const group of state.evidenceGroups) {
      for (const chunk of group.chunks) {
        allowedCitations.add(chunk.citation);
      }
    }

    const verified = verifyAndSanitizeReview(
      state.rawReview!,
      state.requiredSkills,
      allowedCitations,
    );

    return {
      verifiedReview: verified,
      trace: [
        span(
          state.trace.length + 1,
          'verify_citations',
          t0,
          `Verified citations (removed=${verified.guardrailStats.unverifiedCitationsRemoved}, downgraded=${verified.guardrailStats.claimsDowngradedToNoEvidence})`,
        ),
      ],
    };
  };

  return new StateGraph(ReviewAgentState)
    .addNode('load_team', loadTeamNode)
    .addNode('plan_skill_queries', planSkillQueriesNode)
    .addNode('gather_evidence', gatherEvidenceNode)
    .addNode('synthesize_review', synthesizeReviewNode)
    .addNode('verify_citations', verifyCitationsNode)
    .addEdge(START, 'load_team')
    .addEdge('load_team', 'plan_skill_queries')
    .addConditionalEdges('plan_skill_queries', (state) =>
      state.requiredSkills.length > 0 &&
      state.toolCallsUsed < state.maxToolCalls
        ? 'gather_evidence'
        : 'synthesize_review',
    )
    .addConditionalEdges('gather_evidence', shouldContinueGathering)
    .addEdge('synthesize_review', 'verify_citations')
    .addEdge('verify_citations', END)
    .compile();
}
