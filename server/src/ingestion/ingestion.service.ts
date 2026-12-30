import { Inject, Injectable, Logger } from '@nestjs/common';
import { GeminiService } from '../ai/gemini.service.js';
import { buildBm25SparseVector } from '../qdrant/bm25.js';
import { deterministicPointId } from '../qdrant/point-id.js';
import {
  QdrantService,
  type CodeChunkPayload,
  type HybridPoint,
  type TeamPayload,
} from '../qdrant/qdrant.service.js';
import { ByokVaultService } from '../security/byok-vault.service.js';
import { SupabaseService } from '../supabase/supabase.service.js';
import { chunkText } from './chunker.js';
import { GitHubService } from './github.service.js';

const MAX_CHUNKS_PER_REPO = 18;
const MAX_CHUNKS_PER_FILE = 4;

export interface IngestProfileResult {
  githubHandle: string;
  reposProcessed: number;
  reposSkippedUnchanged: number;
  chunksIndexed: number;
  profileUpdated: boolean;
}

export interface IngestTeamResult {
  teamId: string;
  indexed: boolean;
}

@Injectable()
export class IngestionService {
  private readonly logger = new Logger(IngestionService.name);

  constructor(
    @Inject(SupabaseService) private readonly supabase: SupabaseService,
    @Inject(GitHubService) private readonly github: GitHubService,
    @Inject(GeminiService) private readonly gemini: GeminiService,
    @Inject(QdrantService) private readonly qdrant: QdrantService,
    @Inject(ByokVaultService) private readonly byokVault: ByokVaultService,
  ) {}

  async ingestProfile(params: {
    jobRecordId: string;
    userId: string;
    githubHandle: string;
    usedFreeTier: boolean;
    hasByokKey: boolean;
    force?: boolean;
  }): Promise<IngestProfileResult> {
    const { jobRecordId, userId, githubHandle, usedFreeTier, hasByokKey, force } =
      params;

    let apiKeyOverride: string | undefined;
    let profilePersisted = false;

    try {
      if (hasByokKey) {
        apiKeyOverride = await this.byokVault.consumeForJob(jobRecordId);
        if (!apiKeyOverride) {
          throw new Error('BYOK Gemini key expired before worker started');
        }
      }

      const { stats, repos } = await this.github.fetchUserOverview(githubHandle);
      const topRepos = this.github.pickTopRepos(repos, 3);

      // Load previously indexed commit SHAs so unchanged repos skip embedding.
      const { data: prevStates } = await this.supabase.admin
        .from('repo_ingestion_state')
        .select('repo, commit_sha')
        .eq('user_id', userId);

      const lastCommitByRepo = new Map<string, string>(
        (prevStates ?? []).map((r) => [r.repo as string, r.commit_sha as string]),
      );

      let reposProcessed = 0;
      let reposSkippedUnchanged = 0;
      let totalChunksIndexed = 0;
      const flagshipAnalysis: Array<Record<string, unknown>> = [];

      for (const repo of topRepos) {
        const commitSha = await this.github.getHeadCommitSha(
          githubHandle,
          repo.name,
          repo.defaultBranch,
        );

        const alreadyIndexed = lastCommitByRepo.get(repo.name) === commitSha;
        if (!force && alreadyIndexed) {
          this.logger.log(
            `Skipping unchanged repo ${githubHandle}/${repo.name} @ ${commitSha.slice(0, 7)}`,
          );
          reposSkippedUnchanged++;
          continue;
        }

        const bundle = await this.github.fetchRepoBundle(
          githubHandle,
          repo,
          commitSha,
        );

        flagshipAnalysis.push({
          name: bundle.repo,
          stars: bundle.stars,
          languages_byte_breakdown: bundle.languages,
          readme_snippet: bundle.readmeSnippet,
        });

        const pendingChunks: Array<{
          path: string;
          language: string;
          chunkIndex: number;
          content: string;
        }> = [];

        for (const file of bundle.files) {
          const remaining = MAX_CHUNKS_PER_REPO - pendingChunks.length;
          if (remaining <= 0) break;

          const fileChunks = chunkText(file.content, {
            maxChunks: Math.min(MAX_CHUNKS_PER_FILE, remaining),
          });
          for (const chunk of fileChunks) {
            pendingChunks.push({
              path: file.path,
              language: file.language,
              chunkIndex: chunk.index,
              content: chunk.content,
            });
          }
        }

        if (pendingChunks.length > 0) {
          const embedInputs = pendingChunks.map(
            (c) => `Repo: ${repo.name}\nFile: ${c.path}\nLanguage: ${c.language}\n\n${c.content}`,
          );
          const denseVectors = await this.gemini.embedBatch(
            embedInputs,
            apiKeyOverride,
          );

          const points: Array<HybridPoint<CodeChunkPayload>> = pendingChunks.map(
            (chunk, idx) => {
              const id = deterministicPointId(
                `chunk:${userId}:${repo.name}:${chunk.path}:${chunk.chunkIndex}`,
              );
              return {
                id,
                dense: denseVectors[idx],
                bm25: buildBm25SparseVector(
                  `${repo.name} ${chunk.path} ${chunk.content}`,
                ),
                payload: {
                  user_id: userId,
                  github_handle: githubHandle,
                  repo: repo.name,
                  path: chunk.path,
                  commit_sha: commitSha,
                  language: chunk.language,
                  chunk_index: chunk.chunkIndex,
                  content: chunk.content,
                },
              };
            },
          );

          await this.qdrant.upsertCodeChunks(points);
          // Remove stale chunks from earlier commits (handles deleted/renamed files).
          await this.qdrant.deleteRepoChunksExceptCommit(
            userId,
            repo.name,
            commitSha,
          );

          totalChunksIndexed += points.length;
        }

        await this.supabase.admin.from('repo_ingestion_state').upsert({
          user_id: userId,
          repo: repo.name,
          commit_sha: commitSha,
          chunk_count: pendingChunks.length,
          last_indexed_at: new Date().toISOString(),
        });

        reposProcessed++;
      }

      let profileUpdated = false;
      // Only rewrite the developer assessment when we analyzed the full top-repo
      // set (or force=true), so a single-repo incremental update never wipes
      // context from unchanged flagship repos.
      if (
        flagshipAnalysis.length > 0 &&
        (flagshipAnalysis.length === topRepos.length || force)
      ) {
        const assessment = await this.gemini.generateDeveloperProfile(
          {
            overall_stats: stats,
            recent_activity: repos.slice(0, 10).map((r) => ({
              name: r.name,
              description: r.description,
              size: r.size,
            })),
            flagship_projects_analysis: flagshipAnalysis,
          },
          apiKeyOverride,
        );

        const { error: updateError } = await this.supabase.admin
          .from('users')
          .update({
            raw_github_data: repos.slice(0, 15).map((r) => ({
              name: r.name,
              description: r.description,
              language: r.language,
              stars: r.stars,
            })),
            ai_assessment: assessment.ai_assessment,
            ai_primary_stack: assessment.ai_primary_stack,
            ai_weekend_build: assessment.ai_weekend_build,
          })
          .eq('id', userId);

        if (updateError) throw updateError;
        profilePersisted = true;
        profileUpdated = true;
      }

      return {
        githubHandle,
        reposProcessed,
        reposSkippedUnchanged,
        chunksIndexed: totalChunksIndexed,
        profileUpdated,
      };
    } catch (error) {
      if (usedFreeTier && !profilePersisted) {
        await this.supabase.admin.rpc('release_free_profile_generation', {
          p_user_id: userId,
        });
      }
      throw error;
    } finally {
      if (hasByokKey) {
        await this.byokVault.deleteForJob(jobRecordId).catch(() => undefined);
      }
    }
  }

  async ingestTeam(teamId: string): Promise<IngestTeamResult> {
    const { data: team, error } = await this.supabase.admin
      .from('teams')
      .select(
        'id, founder_id, is_active, project_name, project_description, required_skills, required_college, gender_requirement, hackathon_url, max_capacity, founder_github',
      )
      .eq('id', teamId)
      .maybeSingle();

    if (error) throw error;
    if (!team) {
      await this.qdrant.deleteTeamVector(teamId);
      return { teamId, indexed: false };
    }

    const { data: founder } = await this.supabase.admin
      .from('users')
      .select('github_handle, training_ground')
      .eq('id', team.founder_id)
      .maybeSingle();

    const textToEmbed = [
      `Project Name: ${team.project_name}`,
      `Description: ${team.project_description}`,
      `Required Skills: ${team.required_skills}`,
    ].join('\n');

    const [dense] = await this.gemini.embedBatch([textToEmbed]);
    const bm25 = buildBm25SparseVector(textToEmbed);

    const payload: TeamPayload = {
      team_id: team.id as string,
      founder_id: team.founder_id as string,
      is_active: Boolean(team.is_active),
      project_name: team.project_name as string,
      project_description: team.project_description as string,
      required_skills: team.required_skills as string,
      required_college: (team.required_college as string) ?? 'Any',
      gender_requirement: (team.gender_requirement as string) ?? 'Any',
      hackathon_url: (team.hackathon_url as string) ?? '',
      max_capacity: (team.max_capacity as number) ?? 4,
      founder_github:
        (founder?.github_handle as string | null) ??
        (team.founder_github as string | null) ??
        null,
      founder_college: (founder?.training_ground as string | null) ?? null,
    };

    await this.qdrant.upsertTeam({
      id: deterministicPointId(`team:${team.id}`),
      dense,
      bm25,
      payload,
    });

    return { teamId: team.id as string, indexed: true };
  }

  /**
   * Deletes a user's vectors from Qdrant and then removes their auth account
   * (Postgres ON DELETE CASCADE cleans up public.users, teams, swipes, jobs).
   */
  async deleteUserAndVectors(userId: string): Promise<void> {
    await this.qdrant.deleteUserVectors(userId);
    const { error } = await this.supabase.admin.auth.admin.deleteUser(userId);
    if (error) {
      throw error;
    }
  }
}
