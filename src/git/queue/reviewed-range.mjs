import { conflict } from '#core/errors.mjs';
import { git, gitTry, runGit } from '#executor/git.mjs';
import { assertReviewed, unlikeCommit } from '#executor/landing-rule.mjs';

import { assertNames } from '../commit-names.mjs';

/** @import {Names} from '../commit-names.mjs' */
/** @import { Run } from '#executor/conflict-hunks.mjs' */
/** @import { GitOptions } from '#executor/types.d.ts' */
/** @typedef {{expected:string,head:string,method?:string,reviewed?:string,reviewedBase?:string,repaired?:string[],subjects?:Record<string,string>}} Candidate */

const unreviewedParents =
  'Keeping both parents would add commits outside the reviewed range to the target. Land the missing parent first or queue a fix on the target for a new review.';
const unknownRange =
  'Cannot establish the reviewed range. Queue a fix or submit the complete change for a new review';

/** @param {GitOptions} options - Private repository
 * @param {string} tip - Verified remote base
 * @param {string} candidate - Commit to locate
 * @returns {Promise<boolean>}
 * False when the required commit cannot be proven reachable.
 */
export async function includesCommit(options, tip, candidate) {
  // Whoever asks for one commit twice wants to know whether it is there, and
  // most of the time it is not. Only a full id can be compared below.
  let excluded = false;
  if (tip !== candidate && /^[a-f0-9]{40}$/.test(candidate)) {
    const merged = await runGit(['merge-base', candidate, tip], options);
    // The merge base of a commit and its descendant is the commit itself. A
    // tag or a missing object never gets this answer.
    if (merged.code === 0 && merged.stdout.trim() === candidate) {
      return true;
    }
    excluded = merged.code === 0;
  }
  const probe = await runGit(['cat-file', '--batch-check=%(objecttype)'], {
    ...options,
    input: `${candidate}\n`,
  });
  if (probe.code !== 0) {
    throw conflict('Cannot inspect candidate');
  }
  if (probe.stdout.trim() === `${candidate} missing`) {
    return false;
  }
  if (probe.stdout.trim() !== 'commit') {
    throw conflict('Invalid candidate');
  }
  if (excluded) {
    return false;
  }
  const ancestry = await runGit(
    ['merge-base', '--is-ancestor', candidate, tip],
    options
  );
  if (ancestry.code !== 0 && ancestry.code !== 1) {
    throw conflict('Cannot verify remote ancestry');
  }
  return ancestry.code === 0;
}

/** @param {{base?:string,candidate?:string,head:string,reviewedBase?:string,direct?:boolean,reworked?:boolean,subjects?:Record<string,string>,repair?:{report:{equivalent?:boolean,files:string[]}}}} entry - Prepared work
 * @param {string} method - Configured history policy
 * @returns {Candidate} What its own part of a push may contain */
export const candidateOf = (entry, method) => ({
  expected: entry.base ?? '',
  head: entry.candidate ?? '',
  method: landingMethod(entry, method),
  reviewed: entry.head,
  subjects: entry.subjects,
  reviewedBase: entry.reviewedBase,
  // Only files whose exact result had another review may differ.
  repaired:
    entry.repair && !entry.repair.report.equivalent
      ? entry.repair.report.files
      : undefined,
});

/** Every member of a push must add its complete reviewed change on top of the
 * member below it. Checking the whole push at once would not tell which
 * member is missing.
 * @param {GitOptions} options - Private repository
 * @param {string} source - Remote with the reviewed heads
 * @param {{expected:string,head:string,names?:Names}} push - Tested base and pushed commit
 * @param {Candidate[]} parts - Members in order */
export async function assertParts(options, source, push, parts) {
  let below = push.expected;
  for (const part of parts) {
    const { expected, head } = part;
    if (expected !== below) {
      throw conflict('Batch candidates do not follow each other');
    }
    if (expected === head) {
      throw conflict('Job head changed or already landed');
    }
    below = head;
  }
  if (below !== push.head) {
    throw conflict('Batch candidates do not add up to the tested commit');
  }
  for (const part of parts) {
    const { head, reviewed } = part;
    if (reviewed && reviewed !== head) {
      await git(['fetch', '--no-tags', '--', source, reviewed], options);
    }
    await assertCandidate(options, part, push.names);
  }
}

/** A fix is approved for the change that remains. The commits below it can hold
 * rejected content, so they never enter the target's history.
 * @param {{direct?:boolean,reworked?:boolean}} entry - Approved work
 * @param {string} method - Configured history policy
 * @returns {string} The effective integration mode for the accepted range.
 */
export function landingMethod({ direct, reworked }, method) {
  if (reworked) {
    return 'squash';
  }
  return direct ? 'direct' : method;
}

/** Every history policy needs a proven start. A merge also brings in every
 * ancestor of the reviewed head.
 * @param {GitOptions} options - Private repo holding the head and the target
 * @param {{head?:string,reviewedBase?:string}} entry - Approved work
 * @param {string} base - Target tip
 * @param {string} [method] - History policy */
export async function assertRange(options, entry, base, method) {
  const { head, reviewedBase } = entry;
  if (!head || !reviewedBase) {
    throw conflict(unknownRange);
  }
  const contained = await includesCommit(options, head, reviewedBase);
  if (!contained) {
    throw conflict(unknownRange);
  }
  if (method === 'keep' || method === 'direct') {
    const landed = await includesCommit(options, base, reviewedBase);
    if (!landed) {
      throw conflict(unreviewedParents);
    }
  }
}

/** Last check of what a push adds, independent of the integration's evidence.
 * @param {GitOptions} options - Private repository
 * @param {Candidate} target - Approved history
 * @param {Names} [names] - People and profile */
export async function assertCandidate(options, target, names) {
  const { expected, head, method, reviewed, reviewedBase } = target;
  const parents = await git(
    ['show', '--no-show-signature', '-s', '--format=%P', head],
    options
  );
  if (method === 'direct') {
    const descends = await includesCommit(options, head, expected);
    if (reviewed !== head || !descends) {
      throw conflict('Reviewed head changed');
    }
  } else if (method === 'rebase') {
    const mergeBase = await gitTry(['merge-base', expected, head], options);
    const merges = await git(
      ['rev-list', '--merges', `${expected}..${head}`],
      options
    );
    if (mergeBase?.trim() !== expected || merges.trim()) {
      throw conflict('Expected a linear range on the tested base');
    }
  } else if (method === 'keep') {
    if (parents.trim() !== `${expected} ${reviewed}`) {
      throw conflict('Expected the tested base and reviewed head as parents');
    }
  } else if (parents.trim() !== expected) {
    throw conflict('Expected exactly one commit on the tested base');
  }
  await assertRange(
    options,
    { head: reviewed, reviewedBase },
    expected,
    method
  );
  if (names && reviewed && reviewedBase) {
    await assertNames(options, names, {
      head,
      tips: [expected],
      reviewed: [reviewed, `^${reviewedBase}`],
    });
  }
  if (method === 'rebase') {
    await assertCommits(options, target);
  }
  /** @type {Run} */
  const run = (args, input) =>
    git(['--literal-pathspecs', ...args], { ...options, input });
  await assertReviewed(run, {
    base: expected,
    head: String(reviewed),
    fork: String(reviewedBase),
    result: head,
    repaired: target.repaired,
  });
}

/** @param {GitOptions} options - Private repository
 * @param {string} range - Commits to identify, oldest first
 * @param {Record<string,string>} [subjects] - Exact subjects computed by the leader for the approved originals
 * @returns {Promise<{ sha: string; identity: string; }[]>}
 * Commit IDs and signer identities in log order.
 */
const identities = async (options, range, subjects) => {
  const log = await git(
    [
      'log',
      '--no-show-signature',
      '--topo-order',
      '--reverse',
      '--format=%H%x00%an%x00%ae%x00%at%x00%s',
      range,
    ],
    options
  );

  return log
    .split('\n')
    .filter(Boolean)
    .map(line => {
      const sha = line.slice(0, 40);
      const identity = line.slice(41);
      const subject = subjects?.[sha];
      return {
        sha,
        identity: subject
          ? identity.slice(0, identity.lastIndexOf('\0') + 1) + subject
          : identity,
      };
    });
};

/** Replays must match the author, date and exact planned subject.
 * Without one, each commit must also match its original, because the net
 * change can hide what an earlier commit adds. A commit may be absent only if
 * the target contains it, or if it changes nothing in its place.
 * @param {GitOptions} options - Private repository
 * @param {Candidate} target - Linear candidate */
async function assertCommits(
  options,
  { expected, head, reviewed, reviewedBase, repaired, subjects }
) {
  const approved = await identities(
    options,
    `${reviewedBase}..${reviewed}`,
    subjects
  );
  const actual = await identities(options, `${expected}..${head}`);
  /** @type {Run} */
  const run = (args, input) => git(args, { ...options, input });
  /** @type {{original:string,at:string}[]} */
  const absent = [];
  let next = 0;
  let below = expected;
  /** Advance through approved commits until the next replay matches.
   * @param {{sha:string,identity:string}} commit - Candidate commit */
  const matchReplay = async ({ sha, identity }) => {
    let known = false;
    let matched = false;
    while (!matched && next < approved.length) {
      const original = approved[next++];
      if (original.identity === identity) {
        known = true;
        matched = Boolean(repaired);
        if (!matched) {
          const unlike = await unlikeCommit(run, original.sha, sha);
          matched = !unlike.size;
        }
      }
      if (!matched) {
        absent.push({ original: original.sha, at: below });
      }
    }
    if (!matched) {
      throw conflict(
        known
          ? 'Candidate commit differs from the reviewed commit'
          : 'Candidate contains commits outside the reviewed range'
      );
    }
  };

  for (const commit of actual) {
    await matchReplay(commit);
    below = commit.sha;
  }
  for (const { sha } of approved.slice(next)) {
    absent.push({ original: sha, at: head });
  }
  for (const { original, at } of repaired ? [] : absent) {
    const landed = await includesCommit(options, expected, original);
    if (landed) {
      continue;
    }
    const unlike = await unlikeCommit(run, original, at, at);
    if (unlike.size) {
      throw conflict('Candidate omits a reviewed commit');
    }
  }
}
