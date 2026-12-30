import 'reflect-metadata';
import { Redis } from 'ioredis';
import { GeminiService } from '../src/ai/gemini.service.js';
import { loadEnv } from '../src/config/env.js';
import { GitHubService } from '../src/ingestion/github.service.js';
import { IngestionService } from '../src/ingestion/ingestion.service.js';
import { QdrantService } from '../src/qdrant/qdrant.service.js';
import { ByokVaultService } from '../src/security/byok-vault.service.js';
import { SupabaseService } from '../src/supabase/supabase.service.js';

/**
 * Rebuilds Qdrant collections (`teams` and `code_chunks`) from Supabase.
 * Needed because Qdrant Cloud free tier suspends after 1 week idle and deletes
 * clusters after 4 weeks idle.
 *
 * Usage (from server/):
 *   npm run qdrant:rebuild           # rebuild all teams + developers
 *   npm run qdrant:rebuild -- teams  # rebuild teams only
 */
async function main() {
  try {
    process.loadEnvFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  const env = loadEnv();
  const scope = process.argv[2] ?? 'all';
  const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: 2 });

  try {
    const supabase = new SupabaseService(env);
    const qdrant = new QdrantService(env);
    const gemini = new GeminiService(env);
    const github = new GitHubService(env, redis);
    const byok = new ByokVaultService(env, redis);
    const ingestion = new IngestionService(
      supabase,
      github,
      gemini,
      qdrant,
      byok,
    );

    await qdrant.ensureCollections();

    if (scope === 'all' || scope === 'teams') {
      const { data: teams, error } = await supabase.admin
        .from('teams')
        .select('id');
      if (error) throw error;

      console.log(`Rebuilding ${teams?.length ?? 0} team(s) in Qdrant...`);
      for (const team of teams ?? []) {
        const res = await ingestion.ingestTeam(team.id as string);
        console.log(`  - team ${res.teamId}: indexed=${res.indexed}`);
      }
    }

    if (scope === 'all' || scope === 'users') {
      const { data: users, error } = await supabase.admin
        .from('users')
        .select('id, github_handle');
      if (error) throw error;

      console.log(
        `Rebuilding code_chunks for ${users?.length ?? 0} user(s) in Qdrant...`,
      );
      for (const user of users ?? []) {
        const handle = user.github_handle as string | null;
        if (!handle) continue;
        try {
          const res = await ingestion.ingestProfile({
            jobRecordId: `rebuild-${user.id}`,
            userId: user.id as string,
            githubHandle: handle,
            usedFreeTier: false,
            hasByokKey: false,
            force: true,
          });
          console.log(
            `  - @${handle}: repos=${res.reposProcessed}, chunks=${res.chunksIndexed}`,
          );
        } catch (err) {
          console.warn(
            `  - @${handle} skipped: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    console.log('Qdrant rebuild complete.');
  } finally {
    await redis.quit().catch(() => redis.disconnect());
  }
}

main().catch((error) => {
  console.error('Qdrant rebuild failed:', error);
  process.exit(1);
});
