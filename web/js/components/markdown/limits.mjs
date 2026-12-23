export const MARKDOWN_LIMITS = Object.freeze({
  initialChars: 24_000,
  maxChars: 100_000,
  workerTimeoutMs: 4000,
  workerThreshold: 12_000,
  initialBlocks: 80,
  maxNodes: 10_000,
  maxNesting: 24,
  maxInlineFootnotes: 1000,
  diagramChars: 8_000,
  diagramSvgChars: 400_000,
  diagramTimeoutMs: 8_000,
  highlightedChars: 12_000,
});

/**
 * Applies the shared character ceiling to server previews and browser parsing.
 * @param {string} source - Markdown source
 * @param {number} [limit] - Surface-specific character budget
 * @returns {{ source: string, truncated: boolean }} A bounded Markdown prefix
 */
export const boundMarkdown = (source, limit = MARKDOWN_LIMITS.maxChars) => {
  const max = Math.min(MARKDOWN_LIMITS.maxChars, Math.max(1, limit));
  const prefix = source.slice(0, max).toWellFormed();
  return { source: prefix, truncated: source.length > max };
};
