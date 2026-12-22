import { conflict } from '#core/errors.mjs';
import { runCommand } from '#core/process.mjs';
import { git, gitTry } from '#executor/git.mjs';
import {
  approvedPatch,
  assertReverts,
  patch,
  patchKey,
} from '#executor/replay-compare.mjs';
/** @import {GitOptions} from '#executor/types.d.ts' */
/** @typedef {{expected:string,head:string,method?:string,reviewed?:string,reviewedBase?:string,repaired?:boolean}} Candidate */

export const unreviewedParents =
  'Keeping both parents would add commits outside the reviewed range to the target';
export const unknownRange =
  'Cannot establish the reviewed range. Queue a fix or submit the complete change for a new review';

/** @param {GitOptions} options - Private repository
 * @param {string} tip - Verified remote base
 * @param {string} candidate - Commit to locate */
export async function includesCommit(options, tip, candidate) {
  const probe = await runCommand(
    'git',
    ['cat-file', '--batch-check=%(objecttype)'],
    { ...options, input: `${candidate}\n` }
  );
  if (probe.code !== 0) {
    throw conflict('Cannot inspect candidate');
  }
  if (probe.stdout.trim() === `${candidate} missing`) {
    return false;
  }
  if (probe.stdout.trim() !== 'commit') {
    throw conflict('Invalid candidate');
  }
  const ancestry = await runCommand(
    'git',
    ['merge-base', '--is-ancestor', candidate, tip],
    options
  );
  if (ancestry.code !== 0 && ancestry.code !== 1) {
    throw conflict('Cannot verify remote ancestry');
  }
  return ancestry.code === 0;
}

/** A fix is approved for the change that remains. The commits below it can hold
 * rejected content, so they never enter the target's history.
 * @param {{direct?:boolean,reworked?:boolean}} entry - Approved work
 * @param {string} method - Configured history policy */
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
 * @param {Candidate} target - Approved history */
export async function assertCandidate(options, target) {
  const { expected, head, method, reviewed, reviewedBase } = target;
  const parents = await git(['show', '-s', '--format=%P', head], options);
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
  if (method === 'rebase') {
    await assertCommits(options, target);
  } else if (method !== 'direct') {
    if (!target.repaired) {
      const changed = await differs(options, target);
      if (changed) {
        throw conflict('Candidate differs from the reviewed change');
      }
    }
    // An executor from before the upgrade does not check this.
    await assertReverts(
      args => git(['--literal-pathspecs', ...args], options),
      {
        base: expected,
        head: String(reviewed),
        fork: String(reviewedBase),
        result: head,
      }
    );
  }
}

/** Replays keep the author, date and subject, even after a conflict repair.
 * Without one, each commit must also match its original, because the net
 * change can hide what an earlier commit adds.
 * @param {GitOptions} options - Private repository
 * @param {Candidate} target - Linear candidate */
async function assertCommits(
  options,
  { expected, head, reviewed, reviewedBase, repaired }
) {
  /** @param {string} range - Commits to identify, oldest first */
  const identities = async range => {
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
      .map(line => ({ sha: line.slice(0, 40), identity: line.slice(41) }));
  };
  const approved = await identities(`${reviewedBase}..${reviewed}`);
  const actual = await identities(`${expected}..${head}`);
  let next = 0;
  for (const { sha, identity } of actual) {
    let known = false;
    let matched = false;
    while (!matched && next < approved.length) {
      const original = approved[next++];
      if (original.identity === identity) {
        known = true;
        matched = Boolean(repaired);
        if (!matched) {
          const changed = await differs(options, {
            expected: `${sha}^`,
            head: sha,
            reviewed: original.sha,
            reviewedBase: `${original.sha}^`,
          });
          matched = !changed;
        }
      }
    }
    if (!matched) {
      throw conflict(
        known
          ? 'Candidate commit differs from the reviewed commit'
          : 'Candidate contains commits outside the reviewed range'
      );
    }
  }
}

/** Without a verified repair, only a clean application of the range may land.
 * @param {GitOptions} options - Private repository
 * @param {Candidate} target - Squash, merge or one replayed commit */
async function differs(
  options,
  { expected, head, reviewed = '', reviewedBase = '' }
) {
  const merged = await gitTry(
    [
      // The executor's checkout honors merge attributes. Without this option a
      // bare repository would report a conflict for a union merge.
      `--attr-source=${expected}`,
      'merge-tree',
      '--write-tree',
      `--merge-base=${reviewedBase}`,
      expected,
      reviewed,
    ],
    options
  );
  const tree = await git(['rev-parse', `${head}^{tree}`], options);
  if (merged?.trim() === tree.trim()) {
    return false;
  }
  // Merge drivers configured in a checkout do not apply to a bare repository.
  /** @param {string[]} args - Git arguments */
  const run = args => git(args, options);
  const actual = await patch(run, expected, head);
  const range = { base: expected, head: reviewed, fork: reviewedBase };
  const approved = await approvedPatch(run, range, actual);
  return patchKey(approved) !== patchKey(actual);
}
