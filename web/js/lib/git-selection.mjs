/** @typedef {Record<string,'read'|'write'|undefined>} Selection */

/**
 * Merge selected permissions without lowering an existing access level.
 * @param {Selection} previous - Existing choice
 * @param {Selection} next - Additional permissions
 * @returns {Selection} Combined selection
 */
export const unionSelection = (previous, next) => ({
  ...previous,
  ...next,
  ...Object.fromEntries(
    Object.entries(previous).filter(([, access]) => access === 'write')
  ),
});
