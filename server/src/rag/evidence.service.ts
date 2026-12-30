import { Inject, Injectable } from '@nestjs/common';
import { GeminiService } from '../ai/gemini.service.js';
import { buildBm25SparseVector } from '../qdrant/bm25.js';
import {
  CODE_CHUNKS_COLLECTION,
  QdrantService,
} from '../qdrant/qdrant.service.js';
import type { EvidenceChunk, SkillEvidenceGroup } from './citation-guard.js';

/**
 * Retrieves applicant-scoped code chunks from Qdrant using hybrid search
 * (`dense` + `bm25` fused via RRF).
 * Every query is strictly filtered by `user_id == applicantId`.
 */
@Injectable()
export class EvidenceService {
  constructor(
    @Inject(GeminiService) private readonly gemini: GeminiService,
    @Inject(QdrantService) private readonly qdrant: QdrantService,
  ) {}

  async searchDeveloperEvidence(params: {
    applicantId: string;
    query: string;
    limit?: number;
    collectionName?: string;
  }): Promise<EvidenceChunk[]> {
    const limit = Math.min(Math.max(Math.floor(params.limit ?? 3), 1), 10);
    const collection = params.collectionName ?? CODE_CHUNKS_COLLECTION;

    const [dense] = await this.gemini.embedBatch([params.query]);
    const bm25 = buildBm25SparseVector(params.query);

    await this.qdrant.ensureCollections();
    const res = await this.qdrant.client.query(collection, {
      prefetch: [
        {
          query: dense,
          using: 'dense',
          limit: 20,
          filter: {
            must: [{ key: 'user_id', match: { value: params.applicantId } }],
          },
        },
        {
          query: bm25,
          using: 'bm25',
          limit: 20,
          filter: {
            must: [{ key: 'user_id', match: { value: params.applicantId } }],
          },
        },
      ],
      query: { fusion: 'rrf' },
      limit,
      with_payload: true,
    });

    return res.points.map((pt) => {
      const p = (pt.payload ?? {}) as Record<string, unknown>;
      const repo = String(p.repo ?? 'unknown');
      const path = String(p.path ?? 'unknown');
      return {
        citation: `${repo}/${path}`,
        repo,
        path,
        commitSha: String(p.commit_sha ?? ''),
        language: String(p.language ?? 'text'),
        content: String(p.content ?? ''),
        score: Number((pt.score ?? 0).toFixed(4)),
      };
    });
  }

  async retrieveEvidenceBySkills(params: {
    applicantId: string;
    skills: string[];
    chunksPerSkill?: number;
    collectionName?: string;
  }): Promise<{
    evidenceGroups: SkillEvidenceGroup[];
    allowedCitations: Set<string>;
  }> {
    const chunksPerSkill = params.chunksPerSkill ?? 3;
    const evidenceGroups: SkillEvidenceGroup[] = [];
    const allowedCitations = new Set<string>();

    for (const skill of params.skills) {
      const chunks = await this.searchDeveloperEvidence({
        applicantId: params.applicantId,
        query: `${skill} implementation code usage`,
        limit: chunksPerSkill,
        collectionName: params.collectionName,
      });

      for (const chunk of chunks) {
        allowedCitations.add(chunk.citation);
      }

      evidenceGroups.push({ skill, chunks });
    }

    return { evidenceGroups, allowedCitations };
  }
}
