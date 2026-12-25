import { isVespiaryError } from '#core/errors.mjs';
import { git, readGit } from '#executor/git.mjs';
import { mergeReviewed, named } from '#executor/landing-rule.mjs';
import { mergeTree, record, sharedVersion } from '#executor/shared-version.mjs';

import { storedMessage } from '../commit-payload.mjs';

/** @import {GitOptions} from '#executor/types.d.ts' */
/** @import {Run} from '#executor/conflict-hunks.mjs' */
/** @import {Range} from '#executor/shared-version.mjs' */
/** One commit of a candidate, byte for byte: its content, the author line and
 * the message. A commit that copies a reviewed one has that commit's author
 * and message. One the executor writes itself has no author here, which means
 * the project's profile, and its message is worked out for the job that asks.
 * @typedef {{tree:string,author:string|null,message?:string}} Expected */
/** What the queue itself worked out about a candidate before anybody built it.
 * `title` is the approved title of a commit the executor writes itself.
 * @typedef {{commits:Expected[],first:string[],title?:string}} Plan */

const COMMIT_MAX = 1024 * 1024;

/** @param {GitOptions} options - The queue's own repository
 * @param {string} commit - Reviewed commit
 * @returns {Promise<Pick<Expected,'author'|'message'>|undefined>} The bytes a copy of it keeps. Nothing for a commit Git would convert */
async function copied(options, commit) {
  const raw = await readGit(['cat-file', 'commit', commit], {
    ...options,
    maxBytes: COMMIT_MAX,
  });
  const text = raw.toString('latin1');
  const end = text.indexOf('\n\n');
  const headers = text.slice(0, end);
  const author = /^author ([^\n]+)$/m.exec(headers)?.[1];
  if (end < 0 || !author || /^encoding /m.test(headers)) {
    return;
  }
  return { author, message: storedMessage(text.slice(end + 2)) };
}

/** How Git names a conflict of the reviewed change with its target. */
export const CONFLICT = 'Reviewed changes conflict with target in ';

/** Every commit of the range on the target, one on the other.
 * @param {GitOptions} options - The queue's own repository
 * @param {Range} range - Target and reviewed range
 * @returns {Promise<{commits?:Expected[],conflicts?:Set<string>}>} No commits if Git cannot say beforehand, and the files in which one of them conflicts */
async function rebased(options, range) {
  /** @type {Run} */
  const run = (args, input) => git(args, { ...options, input });
  const shared = await sharedVersion(run, range);
  const list = await run([
    'rev-list',
    '--reverse',
    '--parents',
    `${shared}..${range.head}`,
  ]);
  const rows = list
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(row => row.split(' '));
  if (rows.some(row => row.length !== 2)) {
    return {};
  }
  /** @type {Expected[]} */
  const commits = [];
  let below = range.base;
  for (const [commit, parent] of rows) {
    const merged = await mergeTree(run, below, [
      `--merge-base=${parent}`,
      below,
      commit,
    ]);
    if (merged.conflicts.size) {
      return { conflicts: merged.conflicts };
    }
    const current = await run(['rev-parse', `${below}^{tree}`]);
    if (merged.tree !== current.trim()) {
      const source = await copied(options, commit);
      if (!source) {
        return {};
      }
      commits.push({ tree: merged.tree, ...source });
      below = await record(run, merged.tree, [below]);
    }
  }
  return { commits };
}

/** The one commit of a candidate that is no rebase: two parents for a kept
 * history. With conflict repair on, the executor copies the reviewed head.
 * Otherwise it writes a squash itself, as the project's profile.
 * @param {GitOptions} options - The queue's own repository
 * @param {Work} work - Target, reviewed range and history policy
 * @param {string} tree - Content of the merged change
 * @returns {Promise<Plan|undefined>} Nothing if Git cannot say beforehand */
async function single(options, work, tree) {
  const { base, head, method, replays, title } = work;
  const current = await git(['rev-parse', `${base}^{tree}`], options);
  const keep = method === 'keep';
  const first = keep ? [base, head] : [base];
  if (tree === current.trim()) {
    return { commits: [], first };
  }
  if (!keep && !replays) {
    return { commits: [{ tree, author: null }], first, title: title ?? '' };
  }
  const source = await copied(options, head);
  return source && { commits: [{ tree, ...source }], first };
}

/** @typedef {Range & {method:string,replays?:boolean,leader?:boolean,title?:string,unsigned?:boolean}} Work
 * Target, reviewed range and history policy. `replays` with conflict repair
 * on, `unsigned` if nobody needs the plan */

/** The commits a clean candidate consists of, from the two commits the queue
 * already holds. A leader with a conflict fails here, as it did before.
 * @param {GitOptions} options - The queue's own repository
 * @param {Work} work - Target, reviewed range and history policy
 * @returns {Promise<{plan?:Plan,refusal?:string}>} No plan for a change that does not apply cleanly, with what Git refused about it */
export async function planned(options, work) {
  const { method, leader, unsigned } = work;
  const { base, head, fork } = work;
  const range = { base, head, fork };
  /** @type {Run} */
  const run = (args, input) => git(args, { ...options, input });
  try {
    const tree = await mergeReviewed(run, range);
    if (unsigned) {
      return {};
    }
    if (method === 'rebase') {
      const { commits, conflicts } = await rebased(options, range);
      // The whole change applies, but one of its commits does not.
      return conflicts
        ? { refusal: `${CONFLICT}${named(conflicts)}` }
        : { plan: commits && { commits, first: [base] } };
    }
    const plan = await single(options, work, tree);
    return { plan };
  } catch (error) {
    if (leader || !isVespiaryError(error) || error.code !== 'E_CONFLICT') {
      throw error;
    }
    return { refusal: error.message };
  }
}

/** @param {GitOptions} options - The queue's own repository
 * @param {Work} work - Target, reviewed range and history policy
 * @returns {Promise<Plan|undefined>} Nothing for a change that does not apply cleanly */
export async function planCandidate(options, work) {
  const { plan } = await planned(options, work);
  return plan;
}
