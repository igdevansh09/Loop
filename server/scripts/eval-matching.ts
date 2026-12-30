import 'reflect-metadata';
import { readFile, writeFile } from 'node:fs/promises';
import { GoogleGenAI } from '@google/genai';
import { QdrantClient } from '@qdrant/js-client-rest';
import { GeminiService, l2Normalize } from '../src/ai/gemini.service.js';
import { loadEnv } from '../src/config/env.js';
import {
  buildUserQueryText,
  computeSkillOverlap,
} from '../src/matching/matching.service.js';
import { buildBm25SparseVector } from '../src/qdrant/bm25.js';
import { deterministicPointId } from '../src/qdrant/point-id.js';

interface EvalDeveloper {
  id: string;
  handle: string;
  ai_primary_stack: string;
  ai_assessment: string;
  ai_weekend_build: string;
}

interface EvalTeam {
  id: string;
  project_name: string;
  project_description: string;
  required_skills: string;
}

interface EvalLabel {
  developerId: string;
  teamId: string;
  relevance: 0 | 1 | 2;
}

interface EvalDataset {
  developers: EvalDeveloper[];
  teams: EvalTeam[];
  labels: EvalLabel[];
}

interface StrategyMetrics {
  strategy: string;
  precisionAt5Any: number;     // fraction of top-5 with label >= 1 (unlabeled treated as 0)
  precisionAt3Strong: number;  // fraction of top-3 with label === 2
  ndcgAt5: number;             // graded NDCG@5 using 0/1/2 gains
  mrrStrong: number;           // Mean Reciprocal Rank of first label === 2
  hitRateAt1Strong: number;    // % of devs where rank #1 is a strong fit (label === 2)
  p50LatencyMs: number;
  p95LatencyMs: number;
}

const EVAL_COLLECTION = 'eval_teams_tmp';

function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return Number(sorted[idx].toFixed(2));
}

function dcgAtK(relevances: number[], k: number): number {
  let sum = 0;
  for (let i = 0; i < Math.min(k, relevances.length); i++) {
    sum += (Math.pow(2, relevances[i]) - 1) / Math.log2(i + 2);
  }
  return sum;
}

function scoreStrategy(
  strategy: string,
  rankings: Map<string, string[]>,
  latenciesMs: number[],
  dataset: EvalDataset,
): StrategyMetrics {
  const relMap = new Map<string, Map<string, number>>();
  for (const label of dataset.labels) {
    const devMap = relMap.get(label.developerId) ?? new Map<string, number>();
    devMap.set(label.teamId, label.relevance);
    relMap.set(label.developerId, devMap);
  }

  let p5Sum = 0;
  let p3StrongSum = 0;
  let ndcg5Sum = 0;
  let mrrSum = 0;
  let hit1Sum = 0;

  for (const dev of dataset.developers) {
    const ranked = rankings.get(dev.id) ?? [];
    const devLabels = relMap.get(dev.id) ?? new Map<string, number>();

    const rels = ranked.map((tid) => devLabels.get(tid) ?? 0);
    const top5 = rels.slice(0, 5);
    const top3 = rels.slice(0, 3);

    p5Sum += top5.filter((r) => r >= 1).length / 5;
    p3StrongSum += top3.filter((r) => r === 2).length / 3;

    const idealRels = [...devLabels.values()].sort((a, b) => b - a);
    const idcg = dcgAtK(idealRels, 5);
    ndcg5Sum += idcg > 0 ? dcgAtK(rels, 5) / idcg : 0;

    const firstStrongIdx = rels.findIndex((r) => r === 2);
    mrrSum += firstStrongIdx >= 0 ? 1 / (firstStrongIdx + 1) : 0;
    hit1Sum += rels[0] === 2 ? 1 : 0;
  }

  const n = dataset.developers.length;
  return {
    strategy,
    precisionAt5Any: Number((p5Sum / n).toFixed(3)),
    precisionAt3Strong: Number((p3StrongSum / n).toFixed(3)),
    ndcgAt5: Number((ndcg5Sum / n).toFixed(3)),
    mrrStrong: Number((mrrSum / n).toFixed(3)),
    hitRateAt1Strong: Number((hit1Sum / n).toFixed(3)),
    p50LatencyMs: percentile(latenciesMs, 50),
    p95LatencyMs: percentile(latenciesMs, 95),
  };
}

async function embedLegacy001(
  ai: GoogleGenAI,
  texts: string[],
): Promise<number[][]> {
  const out: number[][] = [];
  for (const text of texts) {
    const res = await ai.models.embedContent({
      model: 'gemini-embedding-001',
      contents: text,
      config: { outputDimensionality: 768 },
    });
    const values = res.embeddings?.[0]?.values;
    if (!values || values.length !== 768) {
      throw new Error('Legacy gemini-embedding-001 returned unexpected dims');
    }
    out.push(l2Normalize(values));
  }
  return out;
}

async function main() {
  try {
    process.loadEnvFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  const env = loadEnv();
  if (!env.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY missing in server/.env');

  const rawDataset = await readFile('eval/dataset.json', 'utf8');
  const dataset = JSON.parse(rawDataset) as EvalDataset;
  console.log(
    `Loaded eval dataset: ${dataset.developers.length} devs, ${dataset.teams.length} teams, ${dataset.labels.length} labeled pairs`,
  );

  const gemini = new GeminiService(env);
  const ai = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });
  const qdrant = new QdrantClient({
    url: env.QDRANT_URL,
    apiKey: env.QDRANT_API_KEY,
  });

  const teamTexts = dataset.teams.map((t) =>
    [
      `Project Name: ${t.project_name}`,
      `Description: ${t.project_description}`,
      `Required Skills: ${t.required_skills}`,
    ].join('\n'),
  );
  const devTexts = dataset.developers.map((d) => buildUserQueryText(d));

  // Create fresh isolated eval collection
  const collections = await qdrant.getCollections();
  if (collections.collections.some((c) => c.name === EVAL_COLLECTION)) {
    await qdrant.deleteCollection(EVAL_COLLECTION);
  }
  await qdrant.createCollection(EVAL_COLLECTION, {
    vectors: { dense: { size: env.EMBEDDING_DIMENSIONS, distance: 'Cosine' } },
    sparse_vectors: { bm25: { modifier: 'idf' } },
  });

  try {
    console.log('Embedding teams & developers with gemini-embedding-2...');
    const teamV2 = await gemini.embedBatch(teamTexts);
    const devV2 = await gemini.embedBatch(devTexts);

    let hasLegacy = true;
    let teamV1: number[][] = [];
    let devV1: number[][] = [];
    try {
      console.log('Embedding teams & developers with legacy gemini-embedding-001...');
      teamV1 = await embedLegacy001(ai, teamTexts);
      devV1 = await embedLegacy001(ai, devTexts);
    } catch (err) {
      hasLegacy = false;
      console.warn(
        `Skipping gemini-embedding-001 baseline (unavailable): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    // Load teams into isolated Qdrant eval collection
    await qdrant.upsert(EVAL_COLLECTION, {
      wait: true,
      points: dataset.teams.map((t, i) => ({
        id: deterministicPointId(`eval:${t.id}`),
        vector: {
          dense: teamV2[i],
          bm25: buildBm25SparseVector(teamTexts[i]),
        },
        payload: {
          team_id: t.id,
          required_skills: t.required_skills,
        },
      })),
    });

    const summary: StrategyMetrics[] = [];
    const teamById = new Map(dataset.teams.map((t) => [t.id, t]));

    // Strategy 1: Baseline pgvector-equivalent (gemini-embedding-001 cosine)
    if (hasLegacy) {
      const rankings = new Map<string, string[]>();
      const lats: number[] = [];
      for (let i = 0; i < dataset.developers.length; i++) {
        const t0 = performance.now();
        const scored = dataset.teams
          .map((t, j) => ({
            id: t.id,
            score: cosineSimilarity(devV1[i], teamV1[j]),
          }))
          .sort((a, b) => b.score - a.score);
        lats.push(performance.now() - t0);
        rankings.set(
          dataset.developers[i].id,
          scored.map((s) => s.id),
        );
      }
      summary.push(
        scoreStrategy('baseline_embed001_cosine', rankings, lats, dataset),
      );
    }

    // Strategy 2: Qdrant Dense (gemini-embedding-2)
    {
      const rankings = new Map<string, string[]>();
      const lats: number[] = [];
      for (let i = 0; i < dataset.developers.length; i++) {
        const t0 = performance.now();
        const res = await qdrant.query(EVAL_COLLECTION, {
          query: devV2[i],
          using: 'dense',
          limit: dataset.teams.length,
          with_payload: true,
        });
        lats.push(performance.now() - t0);
        rankings.set(
          dataset.developers[i].id,
          res.points.map((p) => String(p.payload?.team_id)),
        );
      }
      summary.push(
        scoreStrategy('qdrant_dense_embed2', rankings, lats, dataset),
      );
    }

    // Strategy 3: Qdrant Hybrid (dense + bm25 + RRF)
    const hybridScoresByDev = new Map<
      string,
      Array<{ id: string; score: number }>
    >();
    {
      const rankings = new Map<string, string[]>();
      const lats: number[] = [];
      for (let i = 0; i < dataset.developers.length; i++) {
        const bm25 = buildBm25SparseVector(devTexts[i]);
        const t0 = performance.now();
        const res = await qdrant.query(EVAL_COLLECTION, {
          prefetch: [
            { query: devV2[i], using: 'dense', limit: dataset.teams.length },
            { query: bm25, using: 'bm25', limit: dataset.teams.length },
          ],
          query: { fusion: 'rrf' },
          limit: dataset.teams.length,
          with_payload: true,
        });
        lats.push(performance.now() - t0);
        const items = res.points.map((p) => ({
          id: String(p.payload?.team_id),
          score: p.score ?? 0,
        }));
        hybridScoresByDev.set(dataset.developers[i].id, items);
        rankings.set(
          dataset.developers[i].id,
          items.map((x) => x.id),
        );
      }
      summary.push(
        scoreStrategy('qdrant_hybrid_rrf', rankings, lats, dataset),
      );
    }

    // Strategy 4: Qdrant Hybrid RRF + deterministic skill-overlap reranker
    {
      const rankings = new Map<string, string[]>();
      const lats: number[] = [];
      for (let i = 0; i < dataset.developers.length; i++) {
        const dev = dataset.developers[i];
        const items = hybridScoresByDev.get(dev.id) ?? [];
        const maxRrf = Math.max(...items.map((x) => x.score), 0.0001);
        const t0 = performance.now();
        const reranked = items
          .map((item) => {
            const team = teamById.get(item.id)!;
            const overlap = computeSkillOverlap(
              team.required_skills,
              dev.ai_primary_stack,
            );
            return {
              id: item.id,
              score: 0.65 * (item.score / maxRrf) + 0.35 * overlap,
            };
          })
          .sort((a, b) => b.score - a.score);
        lats.push(performance.now() - t0);
        rankings.set(
          dev.id,
          reranked.map((x) => x.id),
        );
      }
      summary.push(
        scoreStrategy('qdrant_hybrid_skill_rerank', rankings, lats, dataset),
      );
    }

    console.log('\n=== Matching Evaluation Summary ===');
    console.table(summary);

    await writeFile(
      'eval/results.json',
      JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          counts: {
            developers: dataset.developers.length,
            teams: dataset.teams.length,
            labeledPairs: dataset.labels.length,
          },
          summary,
        },
        null,
        2,
      ),
      'utf8',
    );
    console.log('Saved eval/results.json');
  } finally {
    await qdrant.deleteCollection(EVAL_COLLECTION).catch(() => undefined);
  }
}

main().catch((error) => {
  console.error('Eval failed:', error);
  process.exit(1);
});
