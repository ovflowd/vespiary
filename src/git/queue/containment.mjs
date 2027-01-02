import { MINUTE_MS } from '#core/constants.mjs';
import { git } from '#executor/git.mjs';

import { digest } from './policy.mjs';

/** @import {Entry} from './merge.mjs' */
/** @import {GitOptions} from '#executor/types.d.ts' */
/** @typedef {{files:number,contained:number}} Coverage */

/** @param {string} path - File or directory
 * @returns {string} Scheduling fingerprint */
const pathKey = path => digest(path).slice(0, 16);

/** Hash each changed path and its directory prefixes for private comparison.
 * @param {string[]} paths - Changed paths from Git
 * @returns {Pick<Entry,'pathKeys'|'ancestorKeys'>} Exact paths and strict ancestors */
export function pathFootprint(paths) {
  const ancestors = new Set();
  for (const path of paths) {
    for (
      let slash = path.indexOf('/');
      slash !== -1;
      slash = path.indexOf('/', slash + 1)
    ) {
      ancestors.add(path.slice(0, slash));
    }
  }
  return {
    pathKeys: paths.map(pathKey),
    ancestorKeys: [...ancestors].map(pathKey),
  };
}

/** Count exact matches, including modes and deletions. A matching hunk can
 * move to another function or become part of a comment.
 * @param {GitOptions} options - Repository with all three commits
 * @param {{base:string,head:string,tip:string}} range - Reviewed range and target
 * @returns {Promise<(Coverage & {paths:string[]})|undefined>} Unknown for an oversized change */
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
    return { paths, files: 0, contained: 0 };
  }
  const later = await git([...diff, head, tip, '--', ...paths], options);
  const changed = new Set(later.split('\0').filter(Boolean));
  // Directory replacements can introduce additional paths under a deletion.
  const contained = paths.filter(
    path =>
      !changed.has(path) &&
      ![...changed].some(name => name.startsWith(`${path}/`))
  ).length;
  return { paths, files: paths.length, contained };
}

/** How often to compare work with the same target when Git gives no answer. */
const COMPARISONS = 3;

/** A Git that was killed once answers the next time. One that takes too long
 * may do so each time, and the work must not wait for it for ever. Passes can
 * follow each other fast, so a fault of a minute counts once.
 * @param {Entry} entry - Reviewed work, being compared since `comparedAt`
 * @param {string} tip - Protected branch
 * @returns {boolean} Whether to go on without an answer */
export const givesUp = (entry, tip) => {
  const now = Number(entry.comparedAt);
  const last = entry.stopped?.tip === tip ? entry.stopped : undefined;
  if (last && now - last.at < MINUTE_MS) {
    return false;
  }
  const times = (last?.times ?? 0) + 1;
  entry.stopped = { tip, times, at: now };
  return times >= COMPARISONS;
};
