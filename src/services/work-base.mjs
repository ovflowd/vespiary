import {
  branchJob,
  qualifiedBranchName,
  queueAddress,
  requestedBranch,
} from '#git/branches/work-target.mjs';
import { sqlList } from '#store/sql.mjs';

import { DELETE_CHUNK } from './constants.mjs';

/** @import {Project,ServiceDeps} from './types.d.ts' */
/** @import {Row} from '#store/types.d.ts' */

const revision = /^[a-f\d]{40,64}$/i;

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

/** @param {Row} row - Job with its checkout evidence
 * @returns {string|undefined} Branch identified by the checkout */
function checkoutBranch(row) {
  if (row.state === 'succeeded' && row.checked_out_base) {
    return row.checked_out_base;
  }
  return requestedBranch(row.base_ref ?? '');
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
  const from = branchJob(ref);
  if (from) {
    return generatedBase(row, from);
  }
  if (ref.startsWith('vespiary-j_')) {
    return {};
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

/** @param {Row} row - Job built on a generated branch
 * @param {string} from - Job named by the branch
 * @returns {{from?:string}} Stack source if recorded or distinguishable
 * from a promoted default */
function generatedBase(row, from) {
  if (
    row.enqueue_default !== null ||
    [row.follow_up, row.fix, row.rerun].includes(from)
  ) {
    return { from };
  }
  return {};
}

/** A custom work branch has no embedded job id. Only earlier work in
 * this repository can have supplied the checkout.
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
    return { base: ref };
  }
  // A queued stack has no checkout yet. Once built, the name alone
  // cannot prove ancestry. Even a matching tip cannot distinguish a
  // stack from a promoted default on jobs without an enqueue record.
  if (
    row.enqueue_default === null ||
    sources.length !== 1 ||
    (row.state === 'succeeded' &&
      (!revision.test(row.base_commit) || row.base_commit !== sources[0].tip))
  ) {
    return {};
  }
  return { from: sources[0].id };
}

/** @typedef {{base?:string,sources:string[]}} Evidence */

/** @param {Map<string,Evidence>} evidence - Recorded branches and dependencies
 * @param {string[]} ids - Requested jobs
 * @returns {Map<string,string>} Only unambiguous branches */
function agreedBases(evidence, ids) {
  /** @type {Map<string,string|undefined>} */
  const resolved = new Map();
  /** A cycle, missing source or disagreement leaves the whole chain unknown.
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
      const other = resolve(source);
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
        (SELECT related_id FROM job_relations WHERE job_id=jobs.id AND relation='rerunOf' LIMIT 1) AS rerun
        FROM jobs WHERE project_id=? AND id IN ${sqlList(chunk)}`,
        [project.id, ...chunk]
      );
      for (const row of jobs) {
        const { from, base } = await step(store, project.id, row);
        if (!from && !base) {
          continue;
        }
        const sources = [
          ...new Set(
            [from, row.follow_up, row.fix, row.review_root].filter(Boolean)
          ),
        ];
        evidence.set(row.id, { base, sources });
        for (const source of sources.filter(id => !seen.has(id))) {
          seen.add(source);
          pending.add(source);
        }
      }
    }
  }
  return agreedBases(evidence, ids);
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
