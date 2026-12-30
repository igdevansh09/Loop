import { describe, expect, it } from 'vitest';
import {
  isAllowedSourceFile,
  redactSecrets,
  shouldSkipRepoPath,
} from '../src/ingestion/file-filter.js';

describe('file-filter', () => {
  it('skips node_modules, lockfiles, binaries, and secret files', () => {
    expect(shouldSkipRepoPath('node_modules/express/index.js')).toBe(true);
    expect(shouldSkipRepoPath('package-lock.json')).toBe(true);
    expect(shouldSkipRepoPath('apps/web/pnpm-lock.yaml')).toBe(true);
    expect(shouldSkipRepoPath('yarn.lock')).toBe(true);
    expect(shouldSkipRepoPath('.env')).toBe(true);
    expect(shouldSkipRepoPath('server/.env.production')).toBe(true);
    expect(shouldSkipRepoPath('keys/server.pem')).toBe(true);
    expect(shouldSkipRepoPath('android/app/google-services.json')).toBe(true);
    expect(shouldSkipRepoPath('assets/logo.png')).toBe(true);
    expect(shouldSkipRepoPath('dist/main.js')).toBe(true);
    expect(shouldSkipRepoPath('dist/bundle.min.js')).toBe(true);
  });

  it('allows real source files, README, and key manifests', () => {
    expect(isAllowedSourceFile('README.md')).toBe(true);
    expect(isAllowedSourceFile('src/jobs/jobs.service.ts')).toBe(true);
    expect(isAllowedSourceFile('backend/app.py')).toBe(true);
    expect(isAllowedSourceFile('migrations/001.sql')).toBe(true);
    expect(isAllowedSourceFile('package.json')).toBe(true);
    expect(isAllowedSourceFile('Dockerfile')).toBe(true);
    expect(isAllowedSourceFile('.env.example')).toBe(false); // safe to skip from code chunks
    expect(isAllowedSourceFile('package-lock.json')).toBe(false);
  });

  it('redacts common secret formats', () => {
    const sample = [
      'const g = "AIzaSyFakeKeyValue12345678901234567890";',
      'const gh = "ghp_1234567890abcdefghij1234567890";',
      'const oa = "sk-proj-1234567890abcdefghijklmnop";',
      'const pem = "-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----";',
    ].join('\n');

    const cleaned = redactSecrets(sample);
    expect(cleaned).not.toContain('AIzaSyFakeKeyValue');
    expect(cleaned).not.toContain('ghp_1234567890');
    expect(cleaned).not.toContain('sk-proj-1234567890');
    expect(cleaned).not.toContain('BEGIN PRIVATE KEY');
    expect(cleaned).toContain('[REDACTED_GOOGLE_KEY]');
    expect(cleaned).toContain('[REDACTED_GITHUB_TOKEN]');
    expect(cleaned).toContain('[REDACTED_API_KEY]');
    expect(cleaned).toContain('[REDACTED_PRIVATE_KEY]');
  });
});
