export interface SparseVector {
  indices: number[];
  values: number[];
}

const STOPWORDS = new Set([
  'the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'can', 'had', 'her',
  'was', 'one', 'our', 'out', 'has', 'have', 'been', 'will', 'with', 'this',
  'that', 'from', 'they', 'into', 'than', 'then', 'them', 'when', 'what',
  'your', 'also', 'more', 'some', 'such', 'only', 'very', 'just', 'over',
  'true', 'false', 'null', 'undefined', 'const', 'let', 'var', 'return',
  'import', 'export', 'default', 'function', 'class', 'async', 'await',
  'from', 'type', 'interface', 'void', 'new', 'this', 'else', 'try', 'catch',
]);

function hashToken(token: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < token.length; i++) {
    hash ^= token.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function tokenizeCodeAndText(text: string): string[] {
  const expanded = text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase();

  const rawTokens = expanded.split(/[^a-z0-9+#]+/).filter(Boolean);

  return rawTokens.filter((token) => {
    if (token.length < 2 || token.length > 48) return false;
    if (STOPWORDS.has(token)) return false;
    if (/^\d+$/.test(token)) return false;
    return true;
  });
}

// BM25 TF weights; Qdrant's modifier: "idf" handles corpus-wide IDF server-side.
export function buildBm25SparseVector(
  text: string,
  options: { k1?: number; b?: number; avgDocLength?: number } = {},
): SparseVector {
  const k1 = options.k1 ?? 1.2;
  const b = options.b ?? 0.75;
  const avgDocLength = options.avgDocLength ?? 120;

  const tokens = tokenizeCodeAndText(text);
  if (tokens.length === 0) {
    return { indices: [], values: [] };
  }

  const countsByIndex = new Map<number, number>();
  for (const token of tokens) {
    const idx = hashToken(token);
    countsByIndex.set(idx, (countsByIndex.get(idx) ?? 0) + 1);
  }

  const docLength = tokens.length;
  const norm = k1 * (1 - b + b * (docLength / avgDocLength));

  const indices: number[] = [];
  const values: number[] = [];

  for (const [idx, tf] of countsByIndex.entries()) {
    indices.push(idx);
    values.push((tf * (k1 + 1)) / (tf + norm));
  }

  return { indices, values };
}
