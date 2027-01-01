import { z } from 'zod';

import { MAX_JOB_SEARCH } from '#services/constants.mjs';

import { MAX_SAMPLES } from './constants.mjs';

const TRUTHY_FLAG = /^(1|true|yes)$/i;

/** Query-string boolean: `1`, `true`, `yes` (anything else false). */
export const queryFlag = z
  .union([z.string(), z.boolean()])
  .optional()
  .transform(
    value =>
      value === true || (typeof value === 'string' && TRUTHY_FLAG.test(value))
  );

/** Comma-separated (or repeated) query values. */
export const queryList = z
  .union([z.string(), z.array(z.string())])
  .optional()
  .transform(value =>
    value === undefined
      ? undefined
      : [value]
          .flat()
          .flatMap(item => item.split(','))
          .map(item => item.trim())
          .filter(Boolean)
  );

/**
 * Text a job's title, prompt, id or branch contains, as `?q`; blank searches
 * nothing.
 */
/** `GET /executor`: `probe` also tries what a job needs on the node. */
export const executorQuery = z.object({ probe: queryFlag.optional() });

export const jobSearchQuery = z.string().trim().max(MAX_JOB_SEARCH).optional();

/** `?since` and `?limit` for the time series of samples. */
export const samplesQuery = z.object({
  since: z.coerce.number().int().min(0).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_SAMPLES).optional(),
});
