import { git } from '#executor/git.mjs';

import { qualifiedBranchName } from '../branches/work-target.mjs';
import { origins } from './repair-origin.mjs';

/** @import { GitOptions } from '#executor/types.d.ts' */
/** @import { Project } from '#services/types.d.ts' */
/** @import { Entry, Lane } from './merge.mjs' */
/** @typedef {Map<string,Map<string,string>>} Heads Branches by remote */

/** @param {string} output - Of git ls-remote
 * @returns {Map<string,string>} Commits by ref */
const advertised = output =>
  new Map(
    output
      .trim()
      .split('\n')
      .map(line => {
        const [sha, ref] = line.split('\t');
        return [ref, sha];
      })
  );

/** @param {Map<string,string>} refs - Branches of the remote
 * @param {Lane} lane - Leased queue
 * @param {Entry} e - Queue entry
 * @returns {string|undefined} Whether a branch behind this approval moved */
export function movedBranch(refs, lane, e) {
  for (const row of [e, ...origins(lane, e)]) {
    const tip = refs.get(`refs/heads/${row.sourceBranch}`);
    if (row.sourceBranch && tip !== row.head) {
      const reason = tip ? 'Reviewed branch moved' : 'Source branch deleted';
      return row === e ? reason : `${reason} for ${row.id}`;
    }
  }
}

/** The lanes of a project share a remote, so in one pass one answer serves them
 * all where this lane has nothing to fetch: its work was compared with the
 * target in that answer, and no branch of it shows as moved or gone. Anything
 * else may have been pushed after the answer, so the remote is asked again.
 * @param {Project} p - Git project
 * @param {Lane} lane - Current queue
 * @param {{entries:Entry[],options:GitOptions,heads?:Heads}} how - Its live work, access, and what this pass was told
 * @returns {Promise<Map<string,string>>} Commits by ref */
export async function remoteHeads(p, lane, { entries, options, heads }) {
  const known = heads?.get(p.source);
  const tip = known?.get(`refs/heads/${qualifiedBranchName(lane.base)}`);
  if (
    known &&
    tip &&
    entries.every(e => e.inspected === tip && !movedBranch(known, lane, e))
  ) {
    return known;
  }
  const output = await git(['ls-remote', '--heads', '--', p.source], options);
  const refs = advertised(output);
  heads?.set(p.source, refs);
  return refs;
}
