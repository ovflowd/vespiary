import { z } from 'zod';

/** What a check job says about each of its checks, as the queue decides by it.
 * @param {unknown} value - Its `mergeReport`
 * @param {number} count - Checks it had to run
 * @returns {string[]|undefined} `ok`, or the exit code and a digest of the
 * output, for every check, else nothing */
export const fingerprintsOf = (value, count) =>
  z
    .array(z.string().regex(/^(?:ok|[1-9]\d*-[a-f0-9]{64})$/))
    .length(count)
    .safeParse(value).data;

/** @param {string} [result] - Fingerprint of a check
 * @returns {boolean} Whether the check could not run */
export const unrun = result => /^12[67]-/.test(result ?? '');
