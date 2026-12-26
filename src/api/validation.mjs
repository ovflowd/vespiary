import { z } from 'zod';

import { parseInput } from '#core/validation.mjs';

import { MAX_ID_LENGTH } from './constants.mjs';

/**
 * zod-validates a request part and throws E_INVALID (400) with the issues.
 *
 * @template {z.ZodType} S
 * @param {S} schema - The schema to parse with
 * @param {unknown} value - The request part; missing reads as `{}`
 * @param {string} [what] - The part's name for the error message
 * @returns {z.output<S>} The parsed value
 */
export const validate = (schema, value, what = 'request') =>
  parseInput(schema, value ?? {}, what);

export const idParams = z.strictObject({
  id: z.string().min(1).max(MAX_ID_LENGTH),
});
