/** @import { Node } from './types.d.ts' */

const cache = new Map();

/**
 * Keeps an abbreviated content hash as the cache index. Entries compare the
 * source as well so a collision cannot substitute another document.
 * @param {string} source - Bounded input
 * @param {'block' | 'inline'} mode - Parsing entry point
 * @returns {string} Cache index
 */
const keyOf = (source, mode) => {
  let hash = 0;
  for (let index = 0; index < source.length; index++) {
    hash = (Math.imul(hash, 31) + source.charCodeAt(index)) | 0;
  }
  return `${mode}:${hash}`;
};

/**
 * Finds a recent tree regardless of whether it was parsed by the worker.
 * @param {string} source - Bounded input
 * @param {'block' | 'inline'} mode - Parsing entry point
 * @returns {Node[] | undefined} A matching tree
 */
export const recallMarkdown = (source, mode) => {
  const found = cache.get(keyOf(source, mode));
  return found?.source === source ? found.nodes : undefined;
};

/**
 * Holds a small number of recent documents in each browser context.
 * @param {string} source - Bounded input
 * @param {'block' | 'inline'} mode - Parsing entry point
 * @param {Node[]} nodes - Parsed tree
 */
export const rememberMarkdown = (source, mode, nodes) => {
  cache.set(keyOf(source, mode), { source, nodes });
  if (cache.size > 24) {
    cache.delete(cache.keys().next().value);
  }
};
