import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { APP_ENV, type AppEnv } from '../config/env.js';
import { REDIS_CLIENT } from '../redis/redis.module.js';
import {
  detectLanguage,
  isAllowedSourceFile,
  redactSecrets,
  scoreSourceFilePriority,
} from './file-filter.js';

export interface GitHubRepoSummary {
  name: string;
  description: string | null;
  language: string | null;
  stars: number;
  size: number;
  defaultBranch: string;
  fork: boolean;
}

export interface FetchedRepoFile {
  path: string;
  language: string;
  content: string;
}

export interface FetchedRepoBundle {
  repo: string;
  stars: number;
  commitSha: string;
  languages: Record<string, number>;
  readmeSnippet: string;
  files: FetchedRepoFile[];
}

interface TreeEntry {
  path: string;
  type: string;
  size?: number;
}

const MAX_FILE_BYTES = 50_000;
const MAX_FILES_PER_REPO = 10;
const ETAG_TTL_SECONDS = 3600 * 24; // 24 hours

/**
 * Fetches public GitHub repo data with Redis ETag caching (HTTP 304 responses
 * do not consume GitHub's primary rate limit quota).
 */
@Injectable()
export class GitHubService {
  private readonly logger = new Logger(GitHubService.name);

  constructor(
    @Inject(APP_ENV) private readonly env: AppEnv,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  private buildHeaders(etag?: string | null): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github.v3+json',
      'User-Agent': 'loop-backend-ingestion',
    };
    if (this.env.GITHUB_ACCESS_TOKEN) {
      headers.Authorization = `Bearer ${this.env.GITHUB_ACCESS_TOKEN}`;
    }
    if (etag) {
      headers['If-None-Match'] = etag;
    }
    return headers;
  }

  private async fetchJsonCached<T>(url: string): Promise<T> {
    const etagKey = `gh:etag:${url}`;
    const bodyKey = `gh:body:${url}`;

    const cachedEtag = await this.redis.get(etagKey).catch(() => null);
    const response = await fetch(url, {
      headers: this.buildHeaders(cachedEtag),
    });

    if (response.status === 304) {
      const cachedBody = await this.redis.get(bodyKey).catch(() => null);
      if (cachedBody) {
        return JSON.parse(cachedBody) as T;
      }
      // Cache evicted between check and hit — re-fetch without ETag.
      const fresh = await fetch(url, { headers: this.buildHeaders() });
      if (!fresh.ok) {
        throw new Error(`GitHub API error (${fresh.status}) on ${url}`);
      }
      return (await fresh.json()) as T;
    }

    if (!response.ok) {
      throw new Error(`GitHub API error (${response.status}) on ${url}`);
    }

    const data = (await response.json()) as T;
    const newEtag = response.headers.get('etag');
    if (newEtag) {
      await Promise.all([
        this.redis.set(etagKey, newEtag, 'EX', ETAG_TTL_SECONDS),
        this.redis.set(bodyKey, JSON.stringify(data), 'EX', ETAG_TTL_SECONDS),
      ]).catch(() => undefined);
    }

    return data;
  }

  async fetchUserOverview(handle: string): Promise<{
    stats: { bio: string | null; followers: number; total_public_repos: number };
    repos: GitHubRepoSummary[];
  }> {
    const encoded = encodeURIComponent(handle);
    const userData = await this.fetchJsonCached<{
      bio: string | null;
      followers: number;
      public_repos: number;
    }>(`https://api.github.com/users/${encoded}`);

    const rawRepos = await this.fetchJsonCached<
      Array<{
        name: string;
        description: string | null;
        language: string | null;
        stargazers_count: number;
        size: number;
        default_branch: string;
        fork: boolean;
      }>
    >(`https://api.github.com/users/${encoded}/repos?sort=pushed&per_page=30`);

    const repos: GitHubRepoSummary[] = rawRepos
      .filter((r) => !r.fork)
      .map((r) => ({
        name: r.name,
        description: r.description,
        language: r.language,
        stars: r.stargazers_count,
        size: r.size,
        defaultBranch: r.default_branch || 'main',
        fork: r.fork,
      }));

    return {
      stats: {
        bio: userData.bio,
        followers: userData.followers,
        total_public_repos: userData.public_repos,
      },
      repos,
    };
  }

  pickTopRepos(repos: GitHubRepoSummary[], count = 3): GitHubRepoSummary[] {
    return [...repos]
      .sort((a, b) => b.stars * 1000 + b.size - (a.stars * 1000 + a.size))
      .slice(0, count);
  }

  async getHeadCommitSha(
    handle: string,
    repo: string,
    defaultBranch: string,
  ): Promise<string> {
    const url = `https://api.github.com/repos/${encodeURIComponent(handle)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(defaultBranch)}`;
    const data = await this.fetchJsonCached<{ sha: string }>(url);
    return data.sha;
  }

  async fetchRepoBundle(
    handle: string,
    repo: GitHubRepoSummary,
    commitSha: string,
  ): Promise<FetchedRepoBundle> {
    const encodedHandle = encodeURIComponent(handle);
    const encodedRepo = encodeURIComponent(repo.name);

    let languages: Record<string, number> = {};
    try {
      languages = await this.fetchJsonCached<Record<string, number>>(
        `https://api.github.com/repos/${encodedHandle}/${encodedRepo}/languages`,
      );
    } catch {
      this.logger.warn(`Could not fetch languages for ${handle}/${repo.name}`);
    }

    const treeData = await this.fetchJsonCached<{ tree?: TreeEntry[] }>(
      `https://api.github.com/repos/${encodedHandle}/${encodedRepo}/git/trees/${encodeURIComponent(commitSha)}?recursive=1`,
    );

    const candidates = (treeData.tree ?? [])
      .filter(
        (entry) =>
          entry.type === 'blob' &&
          (entry.size ?? 0) > 0 &&
          (entry.size ?? 0) <= MAX_FILE_BYTES &&
          isAllowedSourceFile(entry.path),
      )
      .sort(
        (a, b) =>
          scoreSourceFilePriority(b.path) - scoreSourceFilePriority(a.path),
      )
      .slice(0, MAX_FILES_PER_REPO);

    const files: FetchedRepoFile[] = [];
    let readmeSnippet = 'NO_README_FOUND';

    for (const entry of candidates) {
      try {
        const encodedPath = entry.path
          .split('/')
          .map((seg) => encodeURIComponent(seg))
          .join('/');
        const res = await fetch(
          `https://api.github.com/repos/${encodedHandle}/${encodedRepo}/contents/${encodedPath}?ref=${encodeURIComponent(commitSha)}`,
          {
            headers: {
              ...this.buildHeaders(),
              Accept: 'application/vnd.github.v3.raw',
            },
          },
        );
        if (!res.ok) continue;

        const rawText = await res.text();
        // Skip binary-looking content that slipped past extension checks.
        if (rawText.includes('\0')) continue;

        const cleaned = redactSecrets(rawText);
        if (/^readme(\.md|\.txt)?$/i.test(entry.path)) {
          readmeSnippet =
            cleaned.slice(0, 800) +
            (cleaned.length > 800 ? '...[TRUNCATED]' : '');
        }

        files.push({
          path: entry.path,
          language: detectLanguage(entry.path),
          content: cleaned,
        });
      } catch {
        this.logger.warn(`Failed to fetch ${entry.path} in ${repo.name}`);
      }
    }

    return {
      repo: repo.name,
      stars: repo.stars,
      commitSha,
      languages,
      readmeSnippet,
      files,
    };
  }
}
