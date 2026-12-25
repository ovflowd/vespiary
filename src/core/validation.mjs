import { z } from 'zod';

import { VespiaryError } from './errors.mjs';

/**
 * Parses with zod and throws `E_INVALID` with the issues as details.
 *
 * @template {z.ZodType} S
 * @param {S} schema - The schema
 * @param {unknown} value - The input
 * @param {string} [what] - How the error names the input
 * @returns {z.output<S>} The parsed input
 */
export const parseInput = (schema, value, what = 'input') => {
  const result = schema.safeParse(value);

  if (result.success) {
    return result.data;
  }

  throw new VespiaryError(
    'E_INVALID',
    `invalid ${what}: ${z.prettifyError(result.error)}`,
    {
      details: result.error.issues.map(issue => ({
        path: issue.path.map(String),
        message: issue.message,
        code: issue.code,
      })),
    }
  );
};
