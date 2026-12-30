import { qualifiedBranchName } from '#git/branches/work-target.mjs';
import {
  DEFAULT_BRANCH_PREFIX,
  FALLBACK_BRANCH_PREFIX,
} from '#services/constants.mjs';

import { PermanentJobError } from './errors.mjs';
import { TRACKING } from './tracking-refs.mjs';

/** @import { Job } from '#services/types.d.ts' */
/** @import { GitOptions, WorkspaceContext } from './types.d.ts' */
/**
 * @typedef {object} BaseOptions
 * @property {string | null} baseRef - The job's base ref, or null for the default
 * branch
 * @property {boolean} remote - A clone, whose host has the branches
 * @property {string | null} [start] - Where the work is recorded to start. Given,
 * it stands in for what the host lacks: jobs can write every name in a clone
 */

/**
 * Refs on the path of `branch`: git keeps refs as files, so `a/b` cannot exist
 * next to a branch `a` or below `a/b/`.
 *
 * @param {string} branch - The branch
 * @returns {string[]} Its proper prefixes (`a`, `a/b` for `a/b/c`)
 */
const branchParents = branch => {
  const parts = branch.split('/');

  return parts
    .slice(0, -1)
    .map((_, index) => parts.slice(0, index + 1).join('/'));
};

/**
 * The commit a ref or revision names. A branch of the host is where the host said
 * at the last `syncClone`: jobs can write the clone's own `origin/*`.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} repoDir - The repository
 * @param {string} candidate - A ref or revision
 * @returns {Promise<string | null>} The commit, or null when it names none
 */
export const resolveCommit = async (context, repoDir, candidate) => {
  const named = candidate.startsWith(TRACKING)
    ? context.tips.get(repoDir)?.get(candidate)
    : candidate;
  if (!named) {
    return null;
  }

  const out = await context.probe(
    ['rev-parse', '--verify', '--quiet', `${named}^{commit}`],
    context.at(repoDir)
  );

  return out?.trim() || null;
};

/**
 * The common ancestors a merge reads: the merge bases of its commits and, as
 * git first merges several of those with each other, theirs in turn. Which of
 * them meet depends on git's order, so this takes every pair.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {GitOptions} options - The repository
 * @param {string[]} commits - The commits to merge
 * @returns {Promise<string[]>} The ancestors, none for unrelated commits
 */
export const mergeBases = async (context, options, commits) => {
  const bases = [];
  /** @type {Map<string, string[]>} */
  const known = new Map();
  let merged = commits;
  while (merged.length > 1) {
    const pairs = merged.flatMap((commit, i) =>
      merged.slice(i + 1).map(other => [commit, other])
    );
    const found = [];
    for (const pair of pairs) {
      const key = pair.toSorted().join(' ');
      let shared = known.get(key);
      if (!shared) {
        const out = await context.probe(
          ['merge-base', '--all', ...pair],
          options
        );
        shared = out?.trim().split('\n') ?? [];
        known.set(key, shared);
      }
      found.push(...shared);
    }
    merged = [...new Set(found)];
    bases.push(...merged);
  }

  return bases;
};

/**
 * Where to look for the job's base, most specific first.
 *
 * @param {BaseOptions} options - What the job names
 * @returns {string[]} Refs to try
 */
const baseCandidates = ({ baseRef, remote, start }) => {
  if (!remote) {
    return baseRef ? [`refs/heads/${baseRef}`, baseRef] : ['HEAD'];
  }

  const own = start === undefined ? baseRef : start;
  if (baseRef?.startsWith(TRACKING)) {
    return [baseRef, ...(own && own !== baseRef ? [own] : [])];
  }
  const tracked = `${TRACKING}${baseRef ?? 'HEAD'}`;
  if (!baseRef || own !== baseRef) {
    return [tracked, ...(own ? [own] : [])];
  }
  if (baseRef.startsWith('refs/heads/')) {
    return [baseRef, `${TRACKING}${qualifiedBranchName(baseRef)}`];
  }
  if (baseRef.startsWith('origin/')) {
    // Keep Git's tag and local branch precedence before the tracking fallback.
    return [
      tracked,
      `refs/tags/${baseRef}`,
      `refs/heads/${baseRef}`,
      `refs/remotes/${baseRef}`,
      baseRef,
    ];
  }
  return [tracked, baseRef];
};

const localHeads = 'refs/heads/';

/** Find the first revision the checkout can resolve.
 * @param {WorkspaceContext} context - Trusted Git runner
 * @param {string} repoDir - Source repository
 * @param {BaseOptions} options - Requested base
 * @returns {Promise<{candidate:string,commit:string}|null>} Candidate and tip */
async function findBase(context, repoDir, options) {
  for (const candidate of baseCandidates(options)) {
    const commit = await resolveCommit(context, repoDir, candidate);
    if (commit) {
      return { candidate, commit };
    }
  }
  return null;
}

/** Verify the revision used by checkout names a local branch.
 * @param {WorkspaceContext} context - Trusted Git runner
 * @param {string} repoDir - Source repository
 * @param {string|null} baseRef - Job's checkout base
 * @returns {Promise<{branch:string,commit:string}|null>} Verified branch and tip */
export async function resolveLocalBranch(context, repoDir, baseRef) {
  const found = await findBase(context, repoDir, { baseRef, remote: false });
  if (!found) {
    return null;
  }
  const { candidate, commit } = found;
  const named = await context.probe(
    ['rev-parse', '--verify', '--quiet', '--symbolic-full-name', candidate],
    context.at(repoDir)
  );
  const ref = named?.trim();
  return ref?.startsWith(localHeads)
    ? { branch: ref.slice(localHeads.length), commit }
    : null;
}

/**
 * The commit a job starts from.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} repoDir - The repository
 * @param {BaseOptions} options - What the job names
 * @returns {Promise<{baseCommit:string,checkedOutBase?:string}>} The commit
 * and the host branch that named it, when known
 * @throws {PermanentJobError} When the base ref does not exist
 */
export const resolveBase = async (context, repoDir, options) => {
  const { baseRef, remote } = options;
  const found = await findBase(context, repoDir, options);
  if (found) {
    const { candidate, commit } = found;
    const checkedOutBase =
      remote &&
      candidate.startsWith(TRACKING) &&
      candidate !== `${TRACKING}HEAD`
        ? qualifiedBranchName(candidate)
        : undefined;
    return { baseCommit: commit, checkedOutBase };
  }

  const hint =
    remote && !baseRef
      ? ': the host names no default branch. Set one for the project'
      : '';
  throw new PermanentJobError(
    `base ref ${baseRef ?? 'HEAD'} not found in ${repoDir}${hint}`
  );
};

/**
 * The existing ref that keeps `branch` from being created in one namespace.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} repoDir - The repository
 * @param {string} namespace - `refs/heads` or `refs/remotes/origin`
 * @param {string} branch - The branch to create
 * @returns {Promise<string | null>} The conflicting ref, or null
 */
const conflictIn = async (context, repoDir, namespace, branch) => {
  for (const parent of branchParents(branch)) {
    const found = await resolveCommit(
      context,
      repoDir,
      `${namespace}/${parent}`
    );
    if (found) {
      return `${namespace}/${parent}`;
    }
  }

  const below = await context.probe(
    [
      'for-each-ref',
      '--count=1',
      '--format=%(refname)',
      `${namespace}/${branch}/`,
    ],
    context.at(repoDir)
  );

  return below?.trim() || null;
};

/**
 * The existing ref that keeps `branch` from being created, locally or (for a
 * clone) on the remote.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} repoDir - The repository
 * @param {string} branch - The branch to create
 * @param {boolean} remote - A clone of a remote
 * @returns {Promise<string | null>} The conflicting ref, or null
 */
const branchConflict = async (context, repoDir, branch, remote) => {
  const namespaces = remote
    ? ['refs/heads', 'refs/remotes/origin']
    : ['refs/heads'];
  for (const namespace of namespaces) {
    const conflict = await conflictIn(context, repoDir, namespace, branch);
    if (conflict) {
      return conflict;
    }
  }

  return null;
};

/**
 * The job's branch: its own, else `vespiary/<id>`, or `vespiary-<id>` when a
 * branch named `vespiary` exists.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {Job} job - The job
 * @param {{ repoDir: string, remote: boolean }} repo - The repository, and
 * whether it is a clone
 * @returns {Promise<string>} The branch to create or reuse
 * @throws {PermanentJobError} When neither name can be created
 */
export const chooseBranch = async (context, job, { repoDir, remote }) => {
  const wanted = job.branch ?? `${DEFAULT_BRANCH_PREFIX}${job.id}`;
  const conflict = await branchConflict(context, repoDir, wanted, remote);
  if (!conflict) {
    return wanted;
  }

  if (job.branch) {
    throw new PermanentJobError(
      `branch ${wanted} cannot be created next to ${conflict}: pick another --branch`
    );
  }

  const fallback = `${FALLBACK_BRANCH_PREFIX}${job.id}`;
  const other = await branchConflict(context, repoDir, fallback, remote);
  if (other) {
    throw new PermanentJobError(
      `neither ${wanted} nor ${fallback} can be created (${conflict}, ${other})`
    );
  }

  context.log.info(
    { jobId: job.id, conflict, branch: fallback },
    'default job branch name is taken; using another'
  );

  return fallback;
};
