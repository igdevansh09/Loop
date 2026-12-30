export interface TextChunk {
  index: number;
  content: string;
}

/**
 * Splits source files and READMEs into overlapping chunks while trying to
 * respect paragraph / blank-line boundaries so code blocks stay readable.
 */
export function chunkText(
  rawText: string,
  options: {
    chunkSize?: number;
    overlap?: number;
    maxChunks?: number;
  } = {},
): TextChunk[] {
  const chunkSize = options.chunkSize ?? 1200;
  const overlap = options.overlap ?? 150;
  const maxChunks = options.maxChunks ?? 6;

  const text = rawText.replace(/\r\n/g, '\n').trim();
  if (!text) return [];

  const chunks: TextChunk[] = [];
  let start = 0;

  while (start < text.length && chunks.length < maxChunks) {
    let end = Math.min(start + chunkSize, text.length);

    if (end < text.length) {
      // Prefer breaking on a blank line or newline inside the last 30% of the chunk.
      const searchFrom = start + Math.floor(chunkSize * 0.7);
      const blankLineBreak = text.lastIndexOf('\n\n', end);
      const lineBreak = text.lastIndexOf('\n', end);

      if (blankLineBreak >= searchFrom) {
        end = blankLineBreak;
      } else if (lineBreak >= searchFrom) {
        end = lineBreak;
      }
    }

    const content = text.slice(start, end).trim();
    if (content.length >= 20) {
      chunks.push({ index: chunks.length, content });
    }

    if (end >= text.length) break;
    start = Math.max(end - overlap, start + 1);
  }

  return chunks;
}
