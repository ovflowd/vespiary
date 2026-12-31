import { invalid } from '#core/errors.mjs';
import {
  branchJob,
  branchName,
  qualifiedBranchName,
  queueAddress,
  requestedBranch,
} from '#git/branches/work-target.mjs';
import { sqlList } from '#store/sql.mjs';

import { DELETE_CHUNK } from './constants.mjs';

/** @import {Project,ServiceDeps} from './types.d.ts' */
/** @import {Row} from '#store/types.d.ts' */

const revision = /^[a-f\d]{40,64}$/i;

/** @typedef {{from?:string,base?:string,stack?:string,needsTarget?:boolean}} BaseStep */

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
  if (row.state === 'succeeded' && typeof row.checked_out_base === 'string') {
    return row.checked_out_base || undefined;
  }
  return requestedBranch(row.base_ref ?? '');
}

/** Use the registry's lane only when the checkout agrees with it.
 * @param {Project} project - Repository source
 * @param {Row} row - Job with a recorded follow-up target
 * @returns {{base?:string}} Validated branch */
function followupBase(project, row) {
  const target = requestedBranch(row.followup_target);
  const checked =
    row.state === 'succeeded' && project.sourceKind !== 'path'
      ? row.checked_out_base
      : checkoutBranch(row);
  return target && checked === target ? { base: target } : {};
}

/** Reviews and queue repairs pin a temporary candidate. Other jobs must
 * account for their recorded checkout even when they continue earlier work.
 * @param {ServiceDeps['store']} store - Job history
 * @param {Project} project - Repository
 * @param {Row} row - Current hop
 * @returns {Promise<BaseStep>} Next job or terminal branch */
async function step(store, project, row) {
  if (
    row.kind === 'review' ||
    (row.created_by === 'merge-queue' &&
      row.merge_head &&
      revision.test(row.base_ref))
  ) {
    return { from: row.parent_id ?? row.review_root };
  }
  if (row.followup_target) {
    // The registry resolved where this work belongs before enqueue. A tip
    // shared with older work cannot turn that target into a stack.
    return followupBase(project, row);
  }
  const ref = checkoutBranch(row);
  if (!ref && !revision.test(row.base_ref)) {
    return {};
  }
  if (ref && matchesDefault(row, ref)) {
    return { base: ref };
  }
  if (!ref) {
    const from = await sourceOf(store, project.id, row, row.base_ref);
    return { from };
  }
  return namedBase(store, project.id, row, ref);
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
 * @returns {Promise<BaseStep>} A branch or a unique stack source */
async function namedBase(store, project, row, ref) {
  const complete = row.state === 'succeeded';
  const tip = complete && revision.test(row.base_commit) ? row.base_commit : '';
  const sources = await store.all(
    `SELECT id, metadata ->> 'commit' AS tip FROM jobs WHERE project_id=? AND branch=? AND id<? AND kind='agent' AND mode='rw' AND state='succeeded'
     ORDER BY CASE WHEN metadata ->> 'commit' = ? THEN 0 ELSE 1 END LIMIT 2`,
    [project, ref, row.id, tip]
  );
  if (!sources.length) {
    return branchJob(ref) ? { needsTarget: true } : { base: ref };
  }
  const matches = complete
    ? sources.filter(source => tip && source.tip === tip)
    : sources;
  const [source] = matches;
  const linked = [row.follow_up, row.fix, row.rerun].includes(source?.id);
  // A generated checkout needs a recorded link until its tip is known.
  // For legacy rows the link also distinguishes stacks from promoted defaults.
  if (
    (row.enqueue_default === null && !linked) ||
    matches.length !== 1 ||
    (!complete && branchJob(ref) && !linked)
  ) {
    return { needsTarget: true };
  }
  return { stack: source.id };
}

/** @typedef {{branch:string,tip:string}} Checkout */
/** @typedef {{base?:string,target?:Checkout,stack?:string,fix?:string,checkout?:Checkout,needsTarget?:boolean,sources:string[]}} Evidence */
/** @typedef {{base:string,target?:Checkout}} ResolvedBase */

/** @param {Checkout|undefined} checkout - Continuation's verified checkout
 * @param {Checkout|undefined} target - Checkout of the saved lane
 * @returns {boolean} Whether both verified the same branch and tip */
function sameCheckout(checkout, target) {
  return Boolean(
    target && checkout?.branch === target.branch && checkout.tip === target.tip
  );
}

/** @param {Map<string,Evidence>} evidence - Recorded branches and dependencies
 * @param {string[]} ids - Requested jobs
 * @returns {Map<string,string>} Only unambiguous branches */
function agreedBases(evidence, ids) {
  /** @type {Map<string,ResolvedBase|undefined>} */
  const resolved = new Map();
  /** A cycle, missing source or disagreement leaves the whole chain unknown.
   * @param {string} id - Job in this project
   * @returns {ResolvedBase|undefined} Branch supported by all evidence */
  function resolve(id) {
    const item = evidence.get(id);
    if (!item || resolved.has(id)) {
      return resolved.get(id);
    }
    resolved.set(id, undefined);
    let branch = item.base;
    let target = item.target;
    for (const source of item.sources) {
      // The job that produced the same tip may have been built for another
      // branch. A verified registry target already explains this fix's checkout.
      if (source === item.stack && target) {
        continue;
      }
      const other = resolve(source);
      if (!other || (branch && branch !== other.base)) {
        return;
      }
      branch = other.base;
      if (source === item.fix && sameCheckout(item.checkout, other.target)) {
        target ??= other.target;
      }
    }
    if (branch && (!item.needsTarget || target)) {
      const result = { base: branch, target };
      resolved.set(id, result);
      return result;
    }
  }
  const bases = new Map();
  for (const id of ids) {
    const result = resolve(id);
    if (result) {
      bases.set(id, result.base);
    }
  }
  return bases;
}

/** @param {Row} row - Job with checkout evidence
 * @returns {Checkout|undefined} The verified branch and exact base tip */
function verifiedCheckout(row) {
  if (
    row.state === 'succeeded' &&
    row.checked_out_base &&
    revision.test(row.base_commit)
  ) {
    return { branch: row.checked_out_base, tip: row.base_commit.toLowerCase() };
  }
}

/** @param {Row} row - Job with its recorded lineage and checkout
 * @param {BaseStep} step - Result of resolving its checkout request
 * @returns {Evidence|undefined} Evidence to resolve alongside related jobs */
function evidenceFor(row, { from, base, stack, needsTarget }) {
  const checkout = verifiedCheckout(row);
  // A continuation may have checked out the saved lane after it moved
  // past the output of the job that originally created the branch.
  if (!from && !base && !stack && !(needsTarget && row.fix && checkout)) {
    return;
  }
  const sources = [
    ...new Set(
      [
        from,
        row.follow_up,
        row.fix,
        row.parent,
        row.rerun,
        row.review_root === row.id ? undefined : row.review_root,
      ].filter(Boolean)
    ),
  ];
  // Check the inferred stack last, after all recorded relationships.
  const inferred = stack && !sources.includes(stack) ? stack : undefined;
  if (inferred) {
    sources.push(inferred);
  }
  return {
    base,
    target: row.followup_target && base ? checkout : undefined,
    stack: inferred,
    fix: row.fix,
    checkout,
    needsTarget,
    sources,
  };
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
        `SELECT id,kind,state,base_ref,enqueue_default,followup_target,checked_out_base,metadata ->> 'baseCommit' AS base_commit,
        parent_id,review_root,created_by,metadata ->> 'mergeHead' AS merge_head,
        (SELECT related_id FROM job_relations WHERE job_id=jobs.id AND relation='followUpOf' LIMIT 1) AS follow_up,
        (SELECT related_id FROM job_relations WHERE job_id=jobs.id AND relation='fixOf' LIMIT 1) AS fix,
        (SELECT related_id FROM job_relations WHERE job_id=jobs.id AND relation='rerunOf' LIMIT 1) AS rerun,
        (SELECT related_id FROM job_relations WHERE job_id=jobs.id AND relation='parent' LIMIT 1) AS parent
        FROM jobs WHERE project_id=? AND id IN ${sqlList(chunk)}`,
        [project.id, ...chunk]
      );
      for (const row of jobs) {
        const checked = await step(store, project, row);
        const item = evidenceFor(row, checked);
        if (!item) {
          continue;
        }
        evidence.set(row.id, item);
        for (const source of item.sources.filter(id => !seen.has(id))) {
          seen.add(source);
          pending.add(source);
        }
      }
    }
  }
  return agreedBases(evidence, ids);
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
