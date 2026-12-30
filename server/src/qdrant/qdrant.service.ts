import { Inject, Injectable, Logger } from '@nestjs/common';
import { QdrantClient } from '@qdrant/js-client-rest';
import { APP_ENV, type AppEnv } from '../config/env.js';
import type { SparseVector } from './bm25.js';

export const CODE_CHUNKS_COLLECTION = 'code_chunks';
export const TEAMS_COLLECTION = 'teams';

export interface CodeChunkPayload extends Record<string, unknown> {
  user_id: string;
  github_handle: string;
  repo: string;
  path: string;
  commit_sha: string;
  language: string;
  chunk_index: number;
  content: string;
}

export interface TeamPayload extends Record<string, unknown> {
  team_id: string;
  founder_id: string;
  is_active: boolean;
  project_name: string;
  project_description: string;
  required_skills: string;
  required_college: string;
  gender_requirement: string;
  hackathon_url: string;
  max_capacity: number;
  founder_github: string | null;
  founder_college: string | null;
}

export interface HybridPoint<T extends Record<string, unknown>> {
  id: string;
  dense: number[];
  bm25: SparseVector;
  payload: T;
}

/**
 * Manages Loop's Qdrant collections:
 *   - code_chunks: developer READMEs & source code chunks
 *   - teams: project descriptions & required skills
 * Both collections use named `dense` (768-d Cosine) + `bm25` (sparse IDF).
 */
@Injectable()
export class QdrantService {
  private readonly logger = new Logger(QdrantService.name);
  readonly client: QdrantClient;
  private readonly dimensions: number;
  private ensuredCollections = false;

  constructor(@Inject(APP_ENV) env: AppEnv) {
    this.dimensions = env.EMBEDDING_DIMENSIONS;
    this.client = new QdrantClient({
      url: env.QDRANT_URL,
      apiKey: env.QDRANT_API_KEY,
    });
  }

  async ensureCollections(): Promise<void> {
    if (this.ensuredCollections) return;

    const existing = await this.client.getCollections();
    const names = new Set(existing.collections.map((c) => c.name));

    if (!names.has(CODE_CHUNKS_COLLECTION)) {
      await this.client.createCollection(CODE_CHUNKS_COLLECTION, {
        vectors: {
          dense: { size: this.dimensions, distance: 'Cosine' },
        },
        sparse_vectors: {
          bm25: { modifier: 'idf' },
        },
      });
      await this.createKeywordIndexes(CODE_CHUNKS_COLLECTION, [
        'user_id',
        'repo',
        'path',
        'commit_sha',
        'language',
      ]);
      this.logger.log(`Created Qdrant collection "${CODE_CHUNKS_COLLECTION}".`);
    }

    if (!names.has(TEAMS_COLLECTION)) {
      await this.client.createCollection(TEAMS_COLLECTION, {
        vectors: {
          dense: { size: this.dimensions, distance: 'Cosine' },
        },
        sparse_vectors: {
          bm25: { modifier: 'idf' },
        },
      });
      await this.createKeywordIndexes(TEAMS_COLLECTION, [
        'team_id',
        'founder_id',
        'required_college',
        'gender_requirement',
      ]);
      await this.client.createPayloadIndex(TEAMS_COLLECTION, {
        field_name: 'is_active',
        field_schema: 'bool',
      });
      this.logger.log(`Created Qdrant collection "${TEAMS_COLLECTION}".`);
    }

    this.ensuredCollections = true;
  }

  private async createKeywordIndexes(
    collection: string,
    fields: string[],
  ): Promise<void> {
    for (const field of fields) {
      await this.client.createPayloadIndex(collection, {
        field_name: field,
        field_schema: 'keyword',
      });
    }
  }

  async upsertCodeChunks(
    points: Array<HybridPoint<CodeChunkPayload>>,
  ): Promise<void> {
    if (points.length === 0) return;
    await this.ensureCollections();

    await this.client.upsert(CODE_CHUNKS_COLLECTION, {
      wait: true,
      points: points.map((p) => ({
        id: p.id,
        vector: {
          dense: p.dense,
          bm25: p.bm25,
        },
        payload: p.payload,
      })),
    });
  }

  async upsertTeam(point: HybridPoint<TeamPayload>): Promise<void> {
    await this.ensureCollections();

    await this.client.upsert(TEAMS_COLLECTION, {
      wait: true,
      points: [
        {
          id: point.id,
          vector: {
            dense: point.dense,
            bm25: point.bm25,
          },
          payload: point.payload,
        },
      ],
    });
  }

  /**
   * Deletes old chunks for a repo so renamed/deleted files don't leave ghosts
   * behind after a new commit is indexed.
   */
  async deleteRepoChunksExceptCommit(
    userId: string,
    repo: string,
    keepCommitSha: string,
  ): Promise<void> {
    await this.ensureCollections();

    await this.client.delete(CODE_CHUNKS_COLLECTION, {
      wait: true,
      filter: {
        must: [
          { key: 'user_id', match: { value: userId } },
          { key: 'repo', match: { value: repo } },
        ],
        must_not: [{ key: 'commit_sha', match: { value: keepCommitSha } }],
      },
    });
  }

  /**
   * Removes every Qdrant point belonging to a deleted user account:
   * all their code_chunks and all teams they founded.
   */
  async deleteUserVectors(userId: string): Promise<void> {
    await this.ensureCollections();

    await this.client.delete(CODE_CHUNKS_COLLECTION, {
      wait: true,
      filter: {
        must: [{ key: 'user_id', match: { value: userId } }],
      },
    });

    await this.client.delete(TEAMS_COLLECTION, {
      wait: true,
      filter: {
        must: [{ key: 'founder_id', match: { value: userId } }],
      },
    });
  }

  async deleteTeamVector(teamId: string): Promise<void> {
    await this.ensureCollections();

    await this.client.delete(TEAMS_COLLECTION, {
      wait: true,
      filter: {
        must: [{ key: 'team_id', match: { value: teamId } }],
      },
    });
  }
}
