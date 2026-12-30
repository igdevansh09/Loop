import { writeFile } from 'node:fs/promises';

interface LoadResult {
  name: string;
  url: string;
  totalRequests: number;
  concurrency: number;
  durationMs: number;
  rps: number;
  statusCounts: Record<string, number>;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  errors: number;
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

async function runBatch(
  name: string,
  url: string,
  totalRequests: number,
  concurrency: number,
): Promise<LoadResult> {
  const latencies: number[] = [];
  const statusCounts: Record<string, number> = {};
  let errors = 0;
  let nextIdx = 0;

  const startedAt = performance.now();

  const worker = async () => {
    while (true) {
      const i = nextIdx++;
      if (i >= totalRequests) break;

      const t0 = performance.now();
      try {
        const res = await fetch(url);
        await res.arrayBuffer();
        const code = String(res.status);
        statusCounts[code] = (statusCounts[code] ?? 0) + 1;
        latencies.push(performance.now() - t0);
      } catch {
        errors++;
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, totalRequests) }, () => worker()),
  );

  const durationMs = Number((performance.now() - startedAt).toFixed(1));
  const rps = Number(((totalRequests / durationMs) * 1000).toFixed(1));

  return {
    name,
    url,
    totalRequests,
    concurrency,
    durationMs,
    rps,
    statusCounts,
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    p99Ms: percentile(latencies, 99),
    errors,
  };
}

async function main() {
  const baseUrl = (process.env.LOADTEST_URL ?? 'http://127.0.0.1:3095').replace(
    /\/+$/,
    '',
  );

  // Batch 1: 50 requests under the 60/min global ThrottlerGuard limit (pure throughput & latency).
  const underLimit = await runBatch(
    'health_under_rate_limit',
    `${baseUrl}/health`,
    50,
    10,
  );

  // Batch 2: 25 additional immediate requests (proves global 60/min ThrottlerGuard returns HTTP 429).
  const overLimit = await runBatch(
    'health_rate_limit_burst',
    `${baseUrl}/health`,
    25,
    10,
  );

  const results = [underLimit, overLimit];
  console.log('\n=== Local Load Test Results ===');
  console.table(
    results.map((r) => ({
      workload: r.name,
      requests: r.totalRequests,
      concurrency: r.concurrency,
      rps: r.rps,
      p50Ms: r.p50Ms,
      p95Ms: r.p95Ms,
      p99Ms: r.p99Ms,
      statuses: JSON.stringify(r.statusCounts),
      errors: r.errors,
    })),
  );

  await writeFile(
    'eval/loadtest-results.json',
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        target: baseUrl,
        note: 'Measured on localhost against compiled dist/main.js with Docker Redis + Qdrant.',
        results,
      },
      null,
      2,
    ),
    'utf8',
  );
  console.log('Saved eval/loadtest-results.json');
}

main().catch((error) => {
  console.error('Load test failed:', error);
  process.exit(1);
});
