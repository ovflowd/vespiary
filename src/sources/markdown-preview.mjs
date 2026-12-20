import {
  boundMarkdown,
  MARKDOWN_LIMITS,
} from '#web/components/markdown/limits.mjs';

/**
 * Reads only a bounded text blob from the same commit pair as the diff.
 * @param {(args: string[]) => Promise<string>} git - Git in the diff repository
 * @param {{ path: string, commit: string, size: number }} file - The selected revision
 * @returns {Promise<{source: string, truncated: boolean} | undefined>} The preview, when available
 */
export const markdownPreview = async (git, { path, commit, size }) => {
  if (
    size > MARKDOWN_LIMITS.maxChars * 4 ||
    !/\.(?:md|markdown|mdown)$/i.test(path)
  ) {
    return undefined;
  }
  if (!size) {
    return boundMarkdown('');
  }
  const source = await git(['cat-file', 'blob', `${commit}:${path}`]);
  return source.includes('\0') ? undefined : boundMarkdown(source);
};
