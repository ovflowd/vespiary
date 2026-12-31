import { git } from '#executor/git.mjs';

/** @import {Entry} from './merge.mjs' */
/** @import {GitOptions} from '#executor/types.d.ts' */
/** @typedef {{files:number,contained:number}} Coverage */

/** Count exact matches, including modes and deletions. A matching hunk can
 * move to another function or become part of a comment.
 * @param {GitOptions} options - Repository with all three commits
 * @param {{base:string,head:string,tip:string}} range - Reviewed range and target
 * @returns {Promise<Coverage|undefined>} Unknown for an oversized change */
export async function coverage(options, { base, head, tip }) {
  const diff = [
    '--literal-pathspecs',
    'diff',
    '--no-renames',
    '--name-only',
    '-z',
  ];
  const out = await git([...diff, base, head, '--'], options);
  const paths = out.split('\0').filter(Boolean);
  if (paths.length > 500 || out.includes('\uFFFD')) {
    return undefined;
  }
  if (!paths.length) {
    return { files: 0, contained: 0 };
  }
  const later = await git([...diff, head, tip, '--', ...paths], options);
  const changed = new Set(later.split('\0').filter(Boolean));
  // Directory replacements can introduce additional paths under a deletion.
  const contained = paths.filter(
    path =>
      !changed.has(path) &&
      ![...changed].some(name => name.startsWith(`${path}/`))
  ).length;
  return { files: paths.length, contained };
}

/** How often to compare work with the same target when Git gives no answer. */
const COMPARISONS = 3;

/** A Git that was killed once answers the next time. One that takes too long
 * may do so each time, and the work must not wait for it for ever.
 * @param {Entry} entry - Reviewed work
 * @param {string} tip - Protected branch
 * @returns {boolean} Whether to go on without an answer */
export const givesUp = (entry, tip) => {
  const { stopped } = entry;
  const times = stopped?.tip === tip ? stopped.times + 1 : 1;
  entry.stopped = { tip, times };
  return times >= COMPARISONS;
};
