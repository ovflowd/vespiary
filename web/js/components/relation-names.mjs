import { checksOf, queueJob, tryLabel } from '../lib/queue-titles.mjs';
import { workTitle } from './truncated-text.mjs';

/** @typedef {{name:string,original?:string,commit?:string,tried?:string}} Name */

/** Rounds and merge queue jobs repeat, so a second one says which try it is.
 * @param {any[]} rows - Linked jobs, oldest first
 * @param {{subject?:string,entry?:any}} [context] - Title the reader already knows and the merge queue entry
 * @returns {Name[]} Names in the order of the rows */
export function namesOf(rows, { subject, entry } = {}) {
  const stored = rows.map(row => ({
    ...row,
    title: row.originalTitle ?? row.title ?? '',
  }));
  const checks = checksOf(stored, entry);
  /** @type {Map<string, number>} */
  const seen = new Map();
  return rows.map((row, i) => {
    const queued = queueJob(stored[i]);
    const title = row.title ? workTitle(row.title) : 'Untitled job';
    if (!queued && !(row.round && title === subject)) {
      return { name: title, original: row.title && stored[i].title };
    }
    const commit = queued?.commit;
    const name = commit
      ? checks(commit)
      : (queued?.name ?? `Round ${row.round}`);
    const count = (seen.get(name) ?? 0) + 1;
    seen.set(name, count);
    return { name, commit, tried: tryLabel(count) };
  });
}
