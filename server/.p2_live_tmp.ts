import 'reflect-metadata';
import { Redis } from 'ioredis';
import { loadEnv } from './src/config/env.js';
import { SupabaseService } from './src/supabase/supabase.service.js';
import { QdrantService } from './src/qdrant/qdrant.service.js';
import { GeminiService } from './src/ai/gemini.service.js';
import { GitHubService } from './src/ingestion/github.service.js';
import { ByokVaultService } from './src/security/byok-vault.service.js';
import { IngestionService } from './src/ingestion/ingestion.service.js';

process.loadEnvFile('.env');
const env = loadEnv();
const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: 2 });

try {
  const supabase = new SupabaseService(env);
  const qdrant = new QdrantService(env);
  const gemini = new GeminiService(env);
  const github = new GitHubService(env, redis);
  const byok = new ByokVaultService(env, redis);
  const ingestion = new IngestionService(supabase, github, gemini, qdrant, byok);

  // 1. Live BYOK Redis encryption/decryption/auto-delete check (dummy string only)
  const testJobId = 'byok-live-smoke-' + Date.now();
  await byok.storeForJob(testJobId, 'dummy-key-never-real');
  const rawStored = await redis.get(`byok:${testJobId}`);
  const isEncrypted = rawStored !== null && !rawStored.includes('dummy-key-never-real');
  const consumed = await byok.consumeForJob(testJobId);
  const afterConsume = await redis.get(`byok:${testJobId}`);
  console.log('1. BYOK live Redis:', JSON.stringify({
    encryptedInRedis: isEncrypted,
    decryptedMatches: consumed === 'dummy-key-never-real',
    deletedAfterConsume: afterConsume === null,
  }));

  // 2. Pick igdevansh09 if present, otherwise first user with github_handle
  let { data: targetUser } = await supabase.admin
    .from('users')
    .select('id, github_handle')
    .ilike('github_handle', 'igdevansh09')
    .maybeSingle();

  if (!targetUser) {
    const { data: first } = await supabase.admin
      .from('users')
      .select('id, github_handle')
      .not('github_handle', 'is', null)
      .limit(1)
      .single();
    targetUser = first;
  }
  if (!targetUser) throw new Error('No user with github_handle found');

  console.log(`2. Testing live profile ingestion for @${targetUser.github_handle}...`);

  // Run 1: Real GitHub -> filter -> chunk -> gemini-embedding-2 -> Qdrant + gemini-3.5-flash-lite
  const run1 = await ingestion.ingestProfile({
    jobRecordId: 'p2-live-run1',
    userId: targetUser.id,
    githubHandle: targetUser.github_handle,
    usedFreeTier: false,
    hasByokKey: false,
    force: true,
  });
  const count1 = await qdrant.client.count('code_chunks', {
    exact: true,
    filter: { must: [{ key: 'user_id', match: { value: targetUser.id } }] },
  });
  console.log('3. Run 1 (force=true):', JSON.stringify({ ...run1, qdrantCount: count1.count }));

  // Run 2: Incremental check (force=false -> must skip unchanged repos!)
  const run2 = await ingestion.ingestProfile({
    jobRecordId: 'p2-live-run2',
    userId: targetUser.id,
    githubHandle: targetUser.github_handle,
    usedFreeTier: false,
    hasByokKey: false,
    force: false,
  });
  const count2 = await qdrant.client.count('code_chunks', {
    exact: true,
    filter: { must: [{ key: 'user_id', match: { value: targetUser.id } }] },
  });
  console.log('4. Run 2 (incremental):', JSON.stringify({ ...run2, qdrantCount: count2.count }));

  // Run 3: Idempotency check (force=true -> deterministic IDs mean EXACT same count!)
  const run3 = await ingestion.ingestProfile({
    jobRecordId: 'p2-live-run3',
    userId: targetUser.id,
    githubHandle: targetUser.github_handle,
    usedFreeTier: false,
    hasByokKey: false,
    force: true,
  });
  const count3 = await qdrant.client.count('code_chunks', {
    exact: true,
    filter: { must: [{ key: 'user_id', match: { value: targetUser.id } }] },
  });
  console.log('5. Run 3 (idempotency force=true):', JSON.stringify({
    ...run3,
    qdrantCount: count3.count,
    zeroDuplicates: count1.count === count3.count,
  }));

  // 6. Teams count in Qdrant
  const teamsCount = await qdrant.client.count('teams', { exact: true });
  console.log('6. Qdrant teams count:', teamsCount.count);
} finally {
  await redis.quit().catch(() => redis.disconnect());
}
