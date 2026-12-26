import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { openNoFollow } from '#core/file-entry.mjs';

import { TRACKING } from './tracking-refs.mjs';

/** @import { WorkspaceContext } from './types.d.ts' */

/** A branch in `FETCH_HEAD`, or `HEAD`, which has no name there. */
const BRANCH = /^([0-9a-f]+)\t(?:not-for-merge)?\t(?:branch '(\S+)' of |\S+$)/;

/**
 * It lies beside the Git folder, where only the daemon can write. In there, a
 * link of a job could lead the daemon's own Git to it.
 *
 * @param {string} repoDir - The shared clone
 * @returns {string} The `FETCH_HEAD` of the last fetch
 */
export const answerIn = repoDir => join(repoDir, 'fetch-head');

/**
 * Leaves what the host said to a new clone, as after a fetch.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} repoDir - The shared clone, still closed to jobs
 * @returns {Promise<void>}
 */
export const leaveAnswer = async (context, repoDir) => {
  const lines = [...(context.tips.get(repoDir) ?? [])].map(
    ([ref, commit]) =>
      `${commit}\tnot-for-merge\tbranch '${ref.slice(TRACKING.length)}' of origin\n`
  );
  await writeFile(answerIn(repoDir), lines.join(''), { mode: 0o600 });
};

/**
 * Where a project's host had its branches when it was last asked, for parts of
 * the daemon that do not fetch themselves. The branches in the shared clone are
 * the jobs' too, this answer is not.
 *
 * @param {string} repoDir - The shared clone
 * @returns {Promise<{ at: number, branches: Map<string, string> } | null>} When
 * that was in ms, and the commit of each branch and of `HEAD`, or null if nobody
 * can say
 */
export const hostBranches = async repoDir => {
  // A job's own can also be one that the daemon may not open.
  const opened = await openNoFollow(answerIn(repoDir), 'file').catch(
    () => null
  );
  if (!opened) {
    return null;
  }

  await using handle = opened.handle;
  const { uid, mode, mtimeMs } = await handle.stat();
  // The folder can have been open to jobs once, before they had a user of their
  // own.
  if (process.getuid && (uid !== process.getuid() || mode & 0o022)) {
    return null;
  }

  const text = await handle.readFile('utf8');
  /** @type {Map<string, string>} */
  const branches = new Map();
  for (const line of text.split('\n')) {
    const [, commit, name = 'HEAD'] = BRANCH.exec(line) ?? [];
    if (commit) {
      branches.set(name, commit);
    }
  }

  return { at: mtimeMs, branches };
};
