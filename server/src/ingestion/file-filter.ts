const IGNORED_DIRS = [
  'node_modules/',
  '.git/',
  '.github/',
  'dist/',
  'build/',
  '.next/',
  '.expo/',
  'out/',
  'coverage/',
  'vendor/',
  '__pycache__/',
  '.venv/',
  'venv/',
  'target/',
  'pods/',
  'android/app/build/',
  'ios/build/',
];

const IGNORED_FILENAMES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
  'bun.lock',
  'poetry.lock',
  'cargo.lock',
  'composer.lock',
  'go.sum',
  'gemfile.lock',
  'google-services.json',
  'googleservice-info.plist',
  'credentials.json',
  'service-account.json',
  'secrets.json',
  'secrets.yaml',
  'secrets.yml',
]);

const IGNORED_EXTENSIONS = [
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.ico', '.bmp',
  '.mp4', '.mov', '.mp3', '.wav', '.ogg', '.woff', '.woff2', '.ttf', '.eot',
  '.pdf', '.zip', '.tar', '.gz', '.7z', '.rar', '.jar', '.apk', '.aab', '.ipa',
  '.exe', '.dll', '.so', '.dylib', '.class', '.pyc', '.wasm', '.sqlite', '.db',
  '.pem', '.key', '.p12', '.pfx', '.jks', '.keystore', '.crt', '.cer',
  '.map', '.min.js', '.min.css', '.snap',
];

const ALLOWED_EXTENSIONS = [
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.go', '.rs', '.java', '.kt', '.swift', '.c', '.cpp', '.h',
  '.sql', '.prisma', '.graphql', '.md',
];

const ALLOWED_FILENAMES = new Set([
  'readme',
  'readme.md',
  'readme.txt',
  'dockerfile',
  'docker-compose.yml',
  'docker-compose.yaml',
  'package.json',
  'pyproject.toml',
  'go.mod',
  'cargo.toml',
]);

export function shouldSkipRepoPath(filePath: string): boolean {
  const lower = filePath.replaceAll('\\', '/').toLowerCase();
  const baseName = lower.split('/').pop() ?? lower;

  if (IGNORED_DIRS.some((dir) => lower.startsWith(dir) || lower.includes(`/${dir}`))) {
    return true;
  }

  // Block any .env file except explicit templates.
  if (
    (baseName === '.env' || baseName.startsWith('.env.')) &&
    !baseName.endsWith('.example') &&
    !baseName.endsWith('.template')
  ) {
    return true;
  }

  if (IGNORED_FILENAMES.has(baseName)) return true;
  if (IGNORED_EXTENSIONS.some((ext) => baseName.endsWith(ext))) return true;

  if (
    baseName.includes('secret') &&
    (baseName.endsWith('.json') || baseName.endsWith('.yaml') || baseName.endsWith('.yml'))
  ) {
    return true;
  }

  return false;
}

export function isAllowedSourceFile(filePath: string): boolean {
  if (shouldSkipRepoPath(filePath)) return false;
  const lower = filePath.replaceAll('\\', '/').toLowerCase();
  const baseName = lower.split('/').pop() ?? lower;

  if (ALLOWED_FILENAMES.has(baseName)) return true;
  return ALLOWED_EXTENSIONS.some((ext) => baseName.endsWith(ext));
}

export function detectLanguage(filePath: string): string {
  const lower = filePath.toLowerCase();
  const baseName = lower.split('/').pop() ?? lower;

  if (baseName === 'dockerfile') return 'dockerfile';
  if (baseName.endsWith('.tsx')) return 'tsx';
  if (baseName.endsWith('.ts')) return 'typescript';
  if (baseName.endsWith('.jsx')) return 'jsx';
  if (baseName.endsWith('.js') || baseName.endsWith('.mjs') || baseName.endsWith('.cjs')) {
    return 'javascript';
  }
  if (baseName.endsWith('.py')) return 'python';
  if (baseName.endsWith('.go')) return 'go';
  if (baseName.endsWith('.rs')) return 'rust';
  if (baseName.endsWith('.java')) return 'java';
  if (baseName.endsWith('.kt')) return 'kotlin';
  if (baseName.endsWith('.sql')) return 'sql';
  if (baseName.endsWith('.md')) return 'markdown';
  if (baseName.endsWith('.json')) return 'json';
  if (baseName.endsWith('.yaml') || baseName.endsWith('.yml')) return 'yaml';
  if (baseName.endsWith('.toml')) return 'toml';
  return 'text';
}

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
  [/\bAIza[0-9A-Za-z\-_]{30,}\b/g, '[REDACTED_GOOGLE_KEY]'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, '[REDACTED_GITHUB_TOKEN]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED_GITHUB_PAT]'],
  [/\bsk-(?:proj-)?[A-Za-z0-9\-_]{20,}\b/g, '[REDACTED_API_KEY]'],
  [/\bxox[baprs]-[A-Za-z0-9\-]{10,}\b/g, '[REDACTED_SLACK_TOKEN]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]'],
  [/eyJ[A-Za-z0-9_\-]{10,}\.eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}/g, '[REDACTED_JWT]'],
];

/**
 * Scrubs common secret patterns from source/README text before chunking or embedding.
 */
export function redactSecrets(text: string): string {
  let cleaned = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    cleaned = cleaned.replace(pattern, replacement);
  }
  return cleaned;
}

/**
 * Ranks candidate source files so we embed the highest-signal code first
 * within free-tier API budgets (entry points, src/, api/, controllers, services).
 */
export function scoreSourceFilePriority(filePath: string): number {
  const lower = filePath.toLowerCase();
  let score = 0;
  if (/^readme(\.md|\.txt)?$/.test(lower)) score += 100;
  if (lower.startsWith('src/') || lower.includes('/src/')) score += 40;
  if (lower.includes('controller') || lower.includes('service') || lower.includes('route')) score += 25;
  if (lower.includes('api/') || lower.includes('server/') || lower.includes('backend/')) score += 20;
  if (lower.endsWith('package.json') || lower.endsWith('pyproject.toml') || lower.endsWith('go.mod')) score += 30;
  if (lower.endsWith('.test.ts') || lower.endsWith('.spec.ts') || lower.includes('__tests__/')) score -= 15;
  if (lower.endsWith('.sql') || lower.endsWith('.prisma')) score += 15;
  return score;
}
