import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { MatchingService } from '../matching/matching.service.js';
import type { EvidenceChunk } from '../rag/citation-guard.js';
import { EvidenceService } from '../rag/evidence.service.js';
import { RagService } from '../rag/rag.service.js';
import { SupabaseService } from '../supabase/supabase.service.js';

export interface SafeTeamView {
  id: string;
  founder_id: string;
  project_name: string;
  project_description: string;
  required_skills: string;
  required_college: string;
  gender_requirement: string;
  max_capacity: number;
  hackathon_url: string;
  is_active: boolean;
  isCallerFounder: boolean;
}

/**
 * Auth-bound, strictly READ-ONLY tool implementations shared by:
 *   1. The MCP v2 server (`createLoopMcpServer`)
 *   2. The LangGraph.js application review agent
 *
 * SECURITY RULE: `callerId` ALWAYS comes from the verified auth token,
 * never from a tool argument. There are zero write/accept/reject tools here.
 */
@Injectable()
export class LoopToolsService {
  constructor(
    @Inject(SupabaseService) private readonly supabase: SupabaseService,
    @Inject(EvidenceService) private readonly evidence: EvidenceService,
    @Inject(MatchingService) private readonly matching: MatchingService,
    @Inject(RagService) private readonly rag: RagService,
  ) {}

  async getTeam(
    callerId: string,
    input: { teamId: string },
  ): Promise<SafeTeamView> {
    const { data: team, error } = await this.supabase.admin
      .from('teams')
      .select(
        'id, founder_id, project_name, project_description, required_skills, required_college, gender_requirement, max_capacity, hackathon_url, is_active',
      )
      .eq('id', input.teamId)
      .maybeSingle();

    if (error) throw error;
    if (!team) {
      throw new NotFoundException('Team not found');
    }

    const isCallerFounder = team.founder_id === callerId;
    if (!team.is_active && !isCallerFounder) {
      throw new NotFoundException('Team not found');
    }

    return {
      id: String(team.id),
      founder_id: String(team.founder_id),
      project_name: String(team.project_name),
      project_description: String(team.project_description),
      required_skills: String(team.required_skills),
      required_college: String(team.required_college ?? 'Any'),
      gender_requirement: String(team.gender_requirement ?? 'Any'),
      max_capacity: Number(team.max_capacity ?? 4),
      hackathon_url: String(team.hackathon_url ?? ''),
      is_active: Boolean(team.is_active),
      isCallerFounder,
    };
  }

  async searchDeveloperEvidence(
    callerId: string,
    input: {
      teamId: string;
      applicantId: string;
      query: string;
      limit?: number;
      collectionName?: string;
    },
  ): Promise<{ chunks: EvidenceChunk[] }> {
    // Founder-only + must-have-applied check!
    await this.rag.assertFounderCanInspectApplicant({
      founderId: callerId,
      teamId: input.teamId,
      applicantId: input.applicantId,
    });

    const chunks = await this.evidence.searchDeveloperEvidence({
      applicantId: input.applicantId,
      query: input.query,
      limit: input.limit ?? 3,
      collectionName: input.collectionName,
    });

    return { chunks };
  }

  async findMatchingTeams(
    callerId: string,
    input: { limit?: number; callerJwt?: string; supabaseAnonKey?: string },
  ) {
    return this.matching.findMatchingTeams({
      userId: callerId,
      limit: input.limit ?? 10,
      callerJwt: input.callerJwt,
      supabaseAnonKey: input.supabaseAnonKey,
    });
  }
}
