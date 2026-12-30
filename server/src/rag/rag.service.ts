import {
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { GeminiService } from '../ai/gemini.service.js';
import { SupabaseService } from '../supabase/supabase.service.js';
import {
  buildGroundedReviewPrompt,
  rawApplicationReviewSchema,
  verifyAndSanitizeReview,
  type VerifiedApplicationReview,
} from './citation-guard.js';
import { EvidenceService } from './evidence.service.js';

export interface ApplicationReviewResponse {
  teamId: string;
  applicantId: string;
  model: string;
  requiredSkills: string[];
  retrievedChunksCount: number;
  review: VerifiedApplicationReview;
  generatedAt: string;
}

@Injectable()
export class RagService {
  constructor(
    @Inject(SupabaseService) private readonly supabase: SupabaseService,
    @Inject(EvidenceService) private readonly evidence: EvidenceService,
    @Inject(GeminiService) private readonly gemini: GeminiService,
  ) {}

  /**
   * Authorization rule (shared with Phase 5 MCP tools):
   * A founder may inspect an applicant's evidence ONLY if:
   *   1. caller owns teamId, AND
   *   2. applicantId actually applied (exists in swipes) to teamId.
   */
  async assertFounderCanInspectApplicant(params: {
    founderId: string;
    teamId: string;
    applicantId: string;
  }) {
    const { data: team, error: teamErr } = await this.supabase.admin
      .from('teams')
      .select(
        'id, founder_id, project_name, project_description, required_skills',
      )
      .eq('id', params.teamId)
      .maybeSingle();

    if (teamErr) throw teamErr;
    if (!team) {
      throw new NotFoundException('Team not found');
    }
    if (team.founder_id !== params.founderId) {
      throw new ForbiddenException(
        'Only the team founder can review applicants',
      );
    }

    const { data: swipe, error: swipeErr } = await this.supabase.admin
      .from('swipes')
      .select('id, direction, status')
      .eq('team_id', params.teamId)
      .eq('swiper_id', params.applicantId)
      .maybeSingle();

    if (swipeErr) throw swipeErr;
    if (!swipe || swipe.direction === 'left') {
      throw new ForbiddenException(
        'Evidence is only available for developers who applied to your team',
      );
    }

    return team;
  }

  async generateApplicationReview(params: {
    founderId: string;
    teamId: string;
    applicantId: string;
    collectionName?: string;
  }): Promise<ApplicationReviewResponse> {
    const team = await this.assertFounderCanInspectApplicant(params);

    const requiredSkills = String(team.required_skills ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const { evidenceGroups, allowedCitations } =
      await this.evidence.retrieveEvidenceBySkills({
        applicantId: params.applicantId,
        skills: requiredSkills,
        chunksPerSkill: 3,
        collectionName: params.collectionName,
      });

    const retrievedChunksCount = evidenceGroups.reduce(
      (sum, g) => sum + g.chunks.length,
      0,
    );

    if (retrievedChunksCount === 0) {
      const emptyReview = verifyAndSanitizeReview(
        {
          summary:
            'No indexed repository code chunks were found for this applicant yet.',
          skills: requiredSkills.map((skill) => ({
            skill,
            status: 'no_evidence',
            evidence_summary: 'no evidence found',
            citations: [],
          })),
          gaps: requiredSkills.map((skill) => `${skill}: no evidence found`),
          questions_to_ask: [
            'Could you share a repository or code sample showing your hands-on work with the required stack?',
          ],
        },
        requiredSkills,
        allowedCitations,
      );

      return {
        teamId: params.teamId,
        applicantId: params.applicantId,
        model: 'none (no indexed evidence)',
        requiredSkills,
        retrievedChunksCount: 0,
        review: emptyReview,
        generatedAt: new Date().toISOString(),
      };
    }

    const prompt = buildGroundedReviewPrompt({
      projectName: String(team.project_name ?? ''),
      projectDescription: String(team.project_description ?? ''),
      requiredSkills,
      evidenceGroups,
    });

    const rawJson = await this.gemini.generateJson(prompt);
    const parsed = rawApplicationReviewSchema.parse(rawJson);
    const verified = verifyAndSanitizeReview(
      parsed,
      requiredSkills,
      allowedCitations,
    );

    return {
      teamId: params.teamId,
      applicantId: params.applicantId,
      model: this.gemini.textModel,
      requiredSkills,
      retrievedChunksCount,
      review: verified,
      generatedAt: new Date().toISOString(),
    };
  }
}
