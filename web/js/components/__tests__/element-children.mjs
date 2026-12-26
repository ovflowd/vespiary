/**
 * The element children of a rendered node, text dropped.
 *
 * @param {any} node - A node of the html tag's output
 * @returns {any[]} Its element children
 */
export const elements = node =>
  [node?.props?.children]
    .flat(Infinity)
    .filter(child => child && typeof child === 'object');
