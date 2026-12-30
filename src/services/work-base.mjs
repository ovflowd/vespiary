import { invalid } from '#core/errors.mjs';
import {
  branchJob,
  branchName,
  qualifiedBranchName,
  queueAddress,
  requestedBranch,
} from '#git/branches/work-target.mjs';
import { fromJson } from '#store/columns.mjs';
import { sqlList } from '#store/sql.mjs';

import { DELETE_CHUNK, JOB_SOURCE_BASES_NAMESPACE } from './constants.mjs';
import { setValue } from './kv.mjs';

/** @import {Project,ServiceDeps} from './types.d.ts' */
/** @import {Row} from '#store/types.d.ts' */

/** A commit, where a job names one instead of a branch. */
export const revision = /^[a-f\d]{40,64}$/i;

/** Follow a pinned checkout without guessing between jobs that produced the
 * same commit. A job name alone is never evidence across projects.
 * @param {ServiceDeps['store']} store - Job history
 * @param {string} project - Repository
 * @param {Row} row - Current hop
 * @param {string} ref - Normalized checkout
 * @returns {Promise<string|undefined>} The job underneath this checkout */
async function sourceOf(store, project, row, ref) {
  if (row.rerun) {
    const source = await store.get(
      "SELECT id FROM jobs WHERE project_id=? AND id=? AND metadata ->> 'baseCommit'=?",
      [project, row.rerun, ref.toLowerCase()]
    );
    if (source) {
      return source.id;
    }
  }
  const rows = await store.all(
    "SELECT id FROM jobs WHERE project_id=? AND kind='agent' AND mode='rw' AND id<? AND state='succeeded' AND metadata ->> 'commit'=? LIMIT 2",
    [project, row.id, ref.toLowerCase()]
  );
  return rows.length === 1 ? rows[0].id : undefined;
}

/** A node reports its checkout, so it only tells apart what the requested base
 * can mean: a branch named `origin/x`, or `x` of the remote.
 * @param {Row} row - Job with its checkout evidence
 * @returns {string|undefined} Branch identified by the checkout */
function checkoutBranch(row) {
  const ref = row.base_ref ?? '';
  const found = row.state === 'succeeded' ? row.checked_out_base : null;
  if (found && [qualifiedBranchName(ref), branchName(ref)].includes(found)) {
    return found;
  }
  return requestedBranch(ref);
}

/** Reviews and queue repairs pin a temporary candidate. Other jobs must
 * account for their recorded checkout even when they continue earlier work.
 * @param {ServiceDeps['store']} store - Job history
 * @param {string} project - Repository id
 * @param {Row} row - Current hop
 * @returns {Promise<{from?:string,base?:string}>} Next job or terminal branch */
async function step(store, project, row) {
  if (
    row.kind === 'review' ||
    (row.created_by === 'merge-queue' &&
      row.merge_head &&
      revision.test(row.base_ref))
  ) {
    return { from: row.parent_id ?? row.review_root };
  }
  const ref = checkoutBranch(row);
  if (!ref && !revision.test(row.base_ref)) {
    return {};
  }
  if (ref && matchesDefault(row, ref)) {
    return { base: ref };
  }
  if (!ref) {
    const from = await sourceOf(store, project, row, row.base_ref);
    return { from };
  }
  return namedBase(store, project, row, ref);
}

/** @param {Row} row - Job with its enqueue record
 * @param {string} ref - Selected checkout branch
 * @returns {boolean} Whether the checkout matches the recorded default */
function matchesDefault(row, ref) {
  const request = row.enqueue_default ?? '';
  // Only evidence from the very same request can prove an origin/ fallback.
  return (
    ref === qualifiedBranchName(request) ||
    (request.startsWith('origin/') &&
      row.base_ref === request &&
      ref === request.slice('origin/'.length))
  );
}

/** Resolve a stack only from an earlier job that recorded this exact branch.
 * A generated-looking name alone can belong to a hosted target.
 * @param {ServiceDeps['store']} store - Job history
 * @param {string} project - Repository id
 * @param {Row} row - Job built on the ref
 * @param {string} ref - Normalized name
 * @returns {Promise<{from?:string,base?:string}>} A branch or a unique source */
async function namedBase(store, project, row, ref) {
  const sources = await store.all(
    "SELECT id, metadata ->> 'commit' AS tip FROM jobs WHERE project_id=? AND branch=? AND id<? AND kind='agent' AND mode='rw' AND state='succeeded' LIMIT 2",
    [project, ref, row.id]
  );
  if (!sources.length) {
    return branchJob(ref) ? {} : { base: ref };
  }
  const linked = [row.follow_up, row.fix, row.rerun].includes(sources[0].id);
  // A generated checkout needs a recorded link until its tip is known.
  // For legacy rows the link also distinguishes stacks from promoted defaults.
  if (
    (row.enqueue_default === null && !linked) ||
    sources.length !== 1 ||
    (row.state === 'succeeded'
      ? !revision.test(row.base_commit) || row.base_commit !== sources[0].tip
      : branchJob(ref) && !linked)
  ) {
    return {};
  }
  return { from: sources[0].id };
}

/** @typedef {{base?:string,sources:string[],kept:Record<string,string>}} Evidence */

/** @param {Map<string,Evidence>} evidence - Recorded branches and dependencies
 * @param {Set<string>} found - Jobs still in the history
 * @param {string[]} ids - Requested jobs
 * @returns {Map<string,string>} Only unambiguous branches */
function agreedBases(evidence, found, ids) {
  /** @type {Map<string,string|undefined>} */
  const resolved = new Map();
  /** A cycle, missing source or disagreement leaves the whole chain unknown.
   * A removed source can still confirm the branch a job itself names.
   * @param {string} id - Job in this project
   * @returns {string|undefined} Branch supported by all evidence */
  function resolve(id) {
    const item = evidence.get(id);
    if (!item || resolved.has(id)) {
      return resolved.get(id);
    }
    resolved.set(id, undefined);
    let branch = item.base;
    for (const source of item.sources) {
      const removed = item.base && !found.has(source);
      const other = removed ? item.kept[source] : resolve(source);
      if (!other || (branch && branch !== other)) {
        return;
      }
      branch = other;
    }
    resolved.set(id, branch);
    return branch;
  }
  const bases = new Map();
  for (const id of ids) {
    const branch = resolve(id);
    if (branch) {
      bases.set(id, branch);
    }
  }
  return bases;
}

/** Resolve from stored work, never from a review's pinned SHA or a caller's
 * targetBranch metadata. Batch the common case of displaying a whole queue.
 * @param {Pick<ServiceDeps,'store'>} deps - Job history
 * @param {Project} project - Repository
 * @param {string[]} ids - Work or reviews
 * @returns {Promise<Map<string,string>>} Known branches only */
export async function workBases({ store }, project, ids) {
  /** @type {Map<string,Evidence>} */
  const evidence = new Map();
  /** @type {Set<string>} */
  const found = new Set();
  const pending = new Set(ids);
  const seen = new Set(ids);
  while (pending.size) {
    const keys = [...pending];
    pending.clear();
    for (let i = 0; i < keys.length; i += DELETE_CHUNK) {
      const chunk = keys.slice(i, i + DELETE_CHUNK);
      const jobs = await store.all(
        `SELECT id,kind,state,base_ref,enqueue_default,checked_out_base,metadata ->> 'baseCommit' AS base_commit,
        parent_id,review_root,created_by,metadata ->> 'mergeHead' AS merge_head,
        (SELECT related_id FROM job_relations WHERE job_id=jobs.id AND relation='followUpOf' LIMIT 1) AS follow_up,
        (SELECT related_id FROM job_relations WHERE job_id=jobs.id AND relation='fixOf' LIMIT 1) AS fix,
        (SELECT related_id FROM job_relations WHERE job_id=jobs.id AND relation='rerunOf' LIMIT 1) AS rerun,
        (SELECT related_id FROM job_relations WHERE job_id=jobs.id AND relation='parent' LIMIT 1) AS parent,
        (SELECT value FROM kv WHERE namespace='${JOB_SOURCE_BASES_NAMESPACE}' AND key=jobs.id) AS source_bases
        FROM jobs WHERE project_id=? AND id IN ${sqlList(chunk)}`,
        [project.id, ...chunk]
      );
      for (const row of jobs) {
        found.add(row.id);
        const { from, base } = await step(store, project.id, row);
        if (!from && !base) {
          continue;
        }
        // Jobs stored by earlier versions took the default branch here.
        const made = [row.parent, row.rerun];
        const sources = [
          ...new Set(
            [
              from,
              row.follow_up,
              row.fix,
              ...made,
              row.review_root === row.id ? undefined : row.review_root,
            ].filter(Boolean)
          ),
        ];
        const kept = fromJson(row.source_bases, {});
        evidence.set(row.id, { base, sources, kept });
        for (const source of sources.filter(id => !seen.has(id))) {
          seen.add(source);
          pending.add(source);
        }
      }
    }
  }
  return agreedBases(evidence, found, ids);
}

/** Removing a source from the history must not take the branch of the work made
 * from it, so record what the sources were for while they are there.
 * @param {ServiceDeps} deps - The transaction that queues the job
 * @param {Project} project - Repository
 * @param {string} id - The new job
 * @param {(string|null|undefined)[]} sources - Jobs it was made from */
export async function keepSourceBases(deps, project, id, sources) {
  const ids = sources.filter(source => typeof source === 'string');
  if (!ids.length) {
    return;
  }
  const bases = await workBases(deps, project, ids);
  if (bases.size) {
    await setValue(deps, {
      namespace: JOB_SOURCE_BASES_NAMESPACE,
      key: id,
      value: Object.fromEntries(bases),
    });
  }
}

/** @param {string} base - Resolved branch
 * @returns {string} The base of a new job. A bare origin/ would mean the
 * remote's branch first. */
export const baseFor = base =>
  base.startsWith('origin/') ? `refs/heads/${base}` : base;

/** Work made from another job is for the branch of that job. A commit, a tag or
 * the branch of a job says nothing about it, so ask then.
 * @param {Pick<ServiceDeps,'store'>} deps - Job history
 * @param {Project} project - Repository
 * @param {string} id - Job the new work comes from
 * @param {boolean} same - Start where that job started if its branch is not
 * known: a copy of it, work that changes nothing or work a worker asks for
 * @returns {Promise<string|null|undefined>} The base of the new job, or nothing
 * for the default branch
 * @throws {VespiaryError} `E_INVALID` when somebody has to name the branch */
export async function keptBase(deps, project, id, same) {
  const row = await deps.store.get(
    'SELECT base_ref FROM jobs WHERE id=? AND project_id=?',
    [id, project.id]
  );
  // Another repository has branches of its own.
  if (!row) {
    return;
  }
  const ref = row.base_ref;
  const named = requestedBranch(ref ?? '');
  // The jobs before it may be gone, or one of them once made this branch.
  if (named && !branchJob(named)) {
    return ref;
  }
  const bases = await workBases(deps, project, [id]);
  const base = bases.get(id);
  if (base) {
    return baseFor(base);
  }
  // Only a checkout can tell which branch these two are.
  const open =
    !ref ||
    ref === 'HEAD' ||
    (ref.startsWith('origin/') && !branchJob(branchName(ref)));
  if (same || open) {
    return ref;
  }
  throw invalid(
    `The branch job ${id} is for is not known: it started from ${ref}. Name the base branch of the new job.`
  );
}

/** @param {string|undefined} base - Resolved branch
 * @param {string[]} served - Configured branches
 * @returns {string|undefined} Why review ends without queue work */
export function outsideQueue(base, served) {
  if (!base) {
    return 'The branch this work was built for is unknown. It will not join the merge queue automatically.';
  }
  if (!queueAddress(served, base)) {
    return `Built for ${base}. The merge queue does not serve this branch.`;
  }
}

/** @param {string|undefined} base - Resolved branch
 * @param {string} target - Landing branch
 * @returns {string|undefined} Warning for a cross-branch landing */
export function branchWarning(base, target) {
  if (!base || !queueAddress([target], base)) {
    const source = base
      ? `Built for ${base}`
      : 'The original branch is unknown';
    return `${source}. Landing on ${target} requires a person to approve this candidate.`;
  }
}
