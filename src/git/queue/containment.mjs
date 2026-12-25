import { git } from '#executor/git.mjs';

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
