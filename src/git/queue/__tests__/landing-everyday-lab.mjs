export const methods = /** @type {const} */ (['squash', 'rebase', 'keep']);

export const checks = [['npm', 'test']];

/** @param {Record<number,string>} edits - Replaced lines
 * @returns {string} Thirty lines */
export const page = edits =>
  Array.from({ length: 30 }, (_, i) => `${edits[i] ?? `line ${i}`}\n`).join('');
