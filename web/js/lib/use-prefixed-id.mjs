import { useId } from 'preact/hooks';

/**
 * A stable, prefixed id for labels and descriptions.
 * @param {string} [prefix] - Readable start of the id
 * @returns {string} e.g. `f-P0-1`, the same on every render
 */
export const usePrefixedId = (prefix = 'f') => `${prefix}-${useId()}`;
