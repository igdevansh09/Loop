<div align="center">
  <img src="./assets/images/icon.png" alt="Loop Logo" width="120" height="120"/>

# Loop

### AI-Powered Hackathon Matchmaking Platform (Mobile App + Async Backend + RAG + MCP Agent)

  <p><b>Discover. Analyze. Verify Evidence. Connect.</b></p>

  <p>
    <img src="https://img.shields.io/badge/React_Native-20232A?style=for-the-badge&logo=react&logoColor=61DAFB"/>
    <img src="https://img.shields.io/badge/Expo-1B1F23?style=for-the-badge&logo=expo&logoColor=white"/>
    <img src="https://img.shields.io/badge/NestJS_12-E0234E?style=for-the-badge&logo=nestjs&logoColor=white"/>
    <img src="https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white"/>
    <img src="https://img.shields.io/badge/Supabase-3ECF8E?style=for-the-badge&logo=supabase&logoColor=white"/>
    <img src="https://img.shields.io/badge/Qdrant-DC244C?style=for-the-badge&logo=qdrant&logoColor=white"/>
  </p>
</div>

---

## Overview

**Loop** is a live hackathon matchmaking app on the Google Play Store. Developers get an AI profile built from their public GitHub repositories and swipe on matched teams. Founders post projects and review applicants.

Alongside the published Expo + Supabase app (kept live and backward-compatible behind a remote feature flag), `server/` adds a TypeScript **NestJS + BullMQ + Qdrant + MCP v2 + LangGraph.js** backend built across Phases 0–6.

- **Demo:** https://youtube.com/shorts/8DR-uTVp00Q?si=oQkI-qy-uLt4wEIb
- **Play Store:** https://play.google.com/store/apps/details?id=com.igdevansh.loop

---

## Architecture

```mermaid
flowchart LR
    APP["Expo App\n(Play Store v1.0.0)"] -->|"feature_flags.advanced_backend_enabled"| FF{"Flag + Timeout\nFallback"}
    FF -->|"false / unreachable"| SUPA["Supabase Edge Functions\n+ pgvector Matching"]
    FF -->|"true"| API["NestJS 12 API\n(Auth Guard, Rate Limits, /health)"]
    API -->|"durable status"| DB[("Supabase Postgres\n(RLS + Vault + Migrations)")]
    API -->|"enqueue jobId = UUID"| R[("Redis / BullMQ")]
    R --> W["BullMQ Worker\n(GitHub ETag, Filter, Chunk, Secret Redact)"]
    W --> GEM["@google/genai\n(gemini-3.5-flash-lite +\ngemini-embedding-2, 768-d L2-norm)"]
    W --> Q[("Qdrant v1.21.0\ncode_chunks & teams\n(dense + BM25 IDF + RRF)")]
    API --> AG["LangGraph.js Review Agent\n(bounded tool calls + trace + cost)"]
    AG --> MCP["MCP v2 Read-Only Tools\n(callerId bound from JWT)"]
    MCP --> Q
    MCP --> DB
```

---

## What Was Built (Phases 0–6)

- **Phase 0 — Security & Schema Baseline:** Pulled full schema into `supabase/migrations/`, scrubbed hardcoded JWTs from HTTP trigger definitions, moved webhooks to Vault-backed `x-webhook-secret`, fixed an infinite `UPDATE` loop on `trigger_analyze_signal`, enforced `auth.uid()` + `SET search_path = ''` on all RPCs, tightened RLS (`users` SELECT, `swipes` self-accept prevention, immutable column guards), revoked `anon` table privileges, and fixed `generate-profile` JWT/GitHub identity verification + atomic free-tier claiming.
- **Phase 1 — Backend Skeleton (`server/`):** NestJS 12 (pure ESM, TypeScript 6), Zod fail-fast env validation, `SupabaseAuthGuard`, global + per-route `ThrottlerGuard`, separate fail-fast API Redis client (`maxRetriesPerRequest: 2`) vs blocking BullMQ worker connection (`maxRetriesPerRequest: null`), durable `public.jobs` table, `ENABLE_WORKER` single-process toggle, Docker Compose (Redis 7 + Qdrant v1.21.0), Vitest tests, and GitHub Actions CI.
- **Phase 2 — Ingestion Pipeline:** Async GitHub repo ingestion with Redis `ETag` (`304`) caching, `commit_sha` incremental skipping (`repo_ingestion_state`), safe file filtering (skips `node_modules/`, lockfiles, binaries, `.env*`, `*.pem/*.key`, `google-services.json`), secret regex redaction, overlapping code chunking (`18` chunks/repo cap), `@google/genai` (`gemini-3.5-flash-lite` + `gemini-embedding-2` truncated to 768-d and L2-normalized), pure TypeScript BM25 sparse vectors with Qdrant `modifier: "idf"`, deterministic UUID v5 point IDs (idempotent upserts), AES-256-GCM short-TTL Redis envelopes for BYOK Gemini keys, `DELETE /v1/users/me` vector cleanup, `qdrant:rebuild` CLI, and dead FCM token cleanup in `push-notification`.
- **Phase 3 — Hybrid Matching & Evals:** `GET /v1/matches` preserving every `match_teams_for_user` filter (`is_active`, `founder_id != userId`, not already swiped) with automatic `pgvector` fallback, plus a reproducible 51-pair local evaluation harness (`server/eval/dataset.json`, `npm run eval:matching`).
- **Phase 4 — Cited RAG & Guardrails:** `POST /v1/rag/application-review` (founder-only, applicant must have swiped right). Searches strictly `user_id == applicantId` chunks per required skill, isolates untrusted repo text in escaped `<untrusted_code_evidence>` delimiters, and runs a deterministic TypeScript citation verifier that strips hallucinated paths and downgrades uncited claims to `"no evidence found"`.
- **Phase 5 — MCP v2 & LangGraph.js Agent:** Three strictly read-only tools via `@modelcontextprotocol/server` (`get_team`, `search_developer_evidence`, `find_matching_teams`) with `callerId` bound server-side from the JWT (zero write/accept/reject tools). Bounded `StateGraph` agent (`POST /v1/agent/review`) enforces `maxToolCalls`, records per-node trace spans, tracks Gemini `usageMetadata` tokens, and always returns `decision: "founder_decides"`.
- **Phase 6 — Feature Flag, Fallback, Load Test & Deploy Config:** `public.feature_flags` table (default `advanced_backend_enabled = false`), OTA-safe `src/lib/backendClient.ts` wired into `useArenaStore.ts` with 8s timeout + transparent Supabase fallback, `server/Dockerfile`, `render.yaml`, and `npm run loadtest`.

---

## Measured Results (Localhost)

All numbers below were measured directly from scripts in this repository — nothing estimated or mocked.

### 1. Matching Evaluation (`npm --prefix server run eval:matching`)
Dataset: `server/eval/dataset.json` — **10 developers, 12 teams, 51 hand-labeled pairs** (graded `0 / 1 / 2`; isolated temporary Qdrant collection).

| Strategy | Precision@5 (`label ≥ 1`) | Precision@3 (`label = 2`) | NDCG@5 | MRR (strong) | Hit@1 (strong) | p50 Latency | p95 Latency |
|---|---:|---:|---:|---:|---:|---:|---:|
| `baseline_embed001_cosine` *(in-memory)* | 0.640 | 0.433 | 0.945 | 1.000 | 1.000 | 0.02 ms | 0.49 ms |
| `qdrant_dense_embed2` | 0.640 | 0.433 | 0.935 | 0.950 | 0.900 | 5.92 ms | 84.00 ms |
| `qdrant_hybrid_rrf` | 0.620 | 0.433 | 0.925 | 0.950 | 0.900 | 5.70 ms | 19.14 ms |
| `qdrant_hybrid_skill_rerank` *(0.65 RRF + 0.35 overlap)* | 0.640 | 0.433 | **0.963** | 1.000 | 1.000 | +0.07 ms\* | +0.39 ms\* |

*\*Rerank latency reflects only the deterministic rerank step on top of `qdrant_hybrid_rrf`. `baseline_embed001_cosine` ran in-memory without Postgres RPC round-trip time.*

**Honest takeaway:** On 12 short team descriptions, raw RRF slightly trailed cosine baseline (`NDCG@5: 0.925` vs `0.945`) because BM25 IDF is noisy on tiny corpora. Adding deterministic skill-overlap reranking raised `NDCG@5` to `0.963`. At Loop's current team-feed scale, `pgvector` remains sufficient for the main swipe feed; Qdrant earns its keep on **chunk-level RAG evidence retrieval** (`user_id`-scoped hybrid search over source code).

### 2. Local Load Test (`npm --prefix server run loadtest`)
Target: `GET /health` (pings live Docker Redis + Qdrant) against compiled `server/dist/main.js` on localhost.

| Workload | Requests | Concurrency | RPS | p50 | p95 | p99 | Status Codes | Errors |
|---|---:|---:|---:|---:|---:|---:|---|---:|
| `health_under_rate_limit` | 50 | 10 | 80.1 | 76.62 ms | 213.48 ms | 271.35 ms | `{"200":50}` | 0 |
| `health_rate_limit_burst` | 25 | 10 | 132.4 | 48.74 ms | 125.29 ms | 129.89 ms | `{"200":9,"429":16}` | 0 |

*(1 startup readiness probe + 50 + 9 = 60 requests/min allowed by global `ThrottlerGuard`, then 16 requests cleanly throttled with HTTP `429`.)*

### 3. Live LangGraph.js Agent Sample Run (`@igdevansh09`, 54 indexed chunks)
- `decision`: `"founder_decides"` | `toolCallsUsed`: `4 / 6` | `totalDurationMs`: `4201.2 ms`
- `tokenUsage`: `3500` prompt + `339` completion = `3839` tokens
- Estimated paid-tier equivalent cost (`gemini-3.5-flash-lite` reference rates `$0.30/1M` input, `$2.50/1M` output; `$0` on free tier): **`$0.001897`**
- Guardrail: `unverifiedCitationsRemoved: 0`, `claimsDowngradedToNoEvidence: 0` (React Native and TypeScript cited real files; Kubernetes reported `"no evidence found"`).

---

## Known Trade-offs & Free-Tier Limits

- **Deferred until a future app update:** `teams.private_community_url` is currently read directly in the published Play Store app's outbound query, so moving it behind an `accepted`-only RPC/table is deferred to avoid breaking existing users.
- **Currently running locally (\$0, no card required):** The live Play Store app remains on Supabase (`advanced_backend_enabled = false`). Optional cloud deployment via `render.yaml` + Qdrant Cloud has free-tier limits: Render web service sleeps after 15 min idle (512 MB RAM, ~50–60s cold start), Render Key Value is 25 MB ephemeral memory, and Qdrant Cloud free tier requires credit card verification (suspends after 1 week idle, deletes after 4 weeks — recover with `npm --prefix server run qdrant:rebuild`).

---

## Getting Started

### Environment Setup

Secrets are split by runtime so server keys never enter the mobile app bundle.

- **Mobile app (`.env` from `.env.example`):** `EXPO_PUBLIC_SUPABASE_URL`, `EXPO_PUBLIC_SUPABASE_ANON_KEY`, optional `EXPO_PUBLIC_BACKEND_URL`.
- **Backend (`server/.env` from `server/.env.example`):** `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `REDIS_URL`, `QDRANT_URL`, `GITHUB_ACCESS_TOKEN`, `GEMINI_API_KEY`, `BYOK_ENCRYPTION_KEY`.
- **Supabase Edge Function secrets:** `GEMINI_API_KEY`, `GITHUB_ACCESS_TOKEN`, `FIREBASE_SERVICE_ACCOUNT`, `WEBHOOK_SECRET`.
- **Supabase Vault (DB webhook triggers):** `webhook_secret` (matches Edge Function secret).

### Run the Backend Locally

```bash
# 1. Start Redis and Qdrant
docker compose -f server/docker-compose.yml up -d --wait

# 2. Install & start NestJS API + BullMQ worker
npm --prefix server install
npm --prefix server run dev

# 3. Verify & run suites
npm --prefix server run typecheck
npm --prefix server test
npm --prefix server run build

# 4. Optional: rebuild Qdrant, run evals, or load test
npm --prefix server run qdrant:rebuild
npm --prefix server run eval:matching
npm --prefix server run loadtest
```

### Run the Mobile App

```bash
npm install
npx expo start
```

---

## Project Structure

```text
loop/
├── src/
│   ├── app/              # Expo Router screens
│   ├── components/       # UI components
│   ├── constants/        # Theme & constants
│   ├── lib/              # Supabase client & flag-gated backendClient.ts
│   └── store/            # Zustand state stores
├── server/
│   ├── src/
│   │   ├── agent/        # LangGraph.js bounded review agent & tracing
│   │   ├── ai/           # @google/genai wrapper, retries, L2-norm, cost calc
│   │   ├── auth/         # SupabaseAuthGuard & @CurrentUser()
│   │   ├── config/       # Zod env validation & global AppConfigModule
│   │   ├── health/       # GET /health (Redis + Qdrant readiness)
│   │   ├── ingestion/    # GitHub ETag fetcher, secret filter, chunker, worker flows
│   │   ├── jobs/         # BullMQ queue, worker, and durable Supabase jobs service
│   │   ├── matching/     # Qdrant hybrid search + pgvector fallback
│   │   ├── mcp/          # MCP v2 (@modelcontextprotocol/server) read-only tools
│   │   ├── qdrant/       # Collections, pure-TS BM25 tokenizer, deterministic IDs
│   │   ├── rag/          # Per-skill retrieval & deterministic citation guardrail
│   │   ├── redis/        # Fail-fast API Redis connection
│   │   ├── security/     # AES-256-GCM ephemeral BYOK vault
│   │   └── supabase/     # Service-role client wrapper
│   ├── scripts/          # rebuild-qdrant.ts, eval-matching.ts, load-test.ts
│   ├── eval/             # dataset.json, results.json, loadtest-results.json
│   ├── test/             # 12 Vitest suites (37 tests)
│   ├── Dockerfile        # Multi-stage production container
│   └── docker-compose.yml
├── supabase/
│   ├── functions/        # Hardened Deno Edge Functions
│   └── migrations/       # Version-controlled SQL schema, RLS, RPCs, feature_flags
├── render.yaml           # Optional free-tier Render Blueprint
└── .github/workflows/    # server-ci.yml
```

---

<div align="center">

<i>Developed by <a href="https://github.com/igdevansh09">Devansh Gupta</a></i>

</div>
