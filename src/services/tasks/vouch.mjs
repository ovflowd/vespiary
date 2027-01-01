/** Which words of a task somebody saw before Vespiary may start it. */

import { createHash } from 'node:crypto';

/**
 * @param {unknown} value - Anything JSON holds
 * @returns {string} A digest of it
 */
export const digestOf = value =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

/**
 * What a job of the task would say and whom it would be for. Another change,
 * such as a linked job, keeps it.
 *
 * @param {{ title: string, body: string, issue: { url: string } | null, fromIssue: boolean, writers: string[] }} task
 * - The task
 * @returns {string} The digest of its words
 */
export const wordsDigest = ({ title, body, issue, fromIssue, writers }) =>
  digestOf([
    title,
    body,
    issue?.url ?? null,
    fromIssue,
    [...writers].toSorted(),
  ]);
