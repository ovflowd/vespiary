import { branchName, jobBranch } from '#git/branches/work-target.mjs';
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
  const below =
    jobBranch.exec(ref)?.[1] ?? /^vespiary-(j_[a-z\d]{22})$/.exec(ref)?.[1];
  if (below) {
    return below;
  }
  if (row.parent_id || row.rerun) {
    return row.rerun ?? row.parent_id;
  }
  const rows = await store.all(
    "SELECT id FROM jobs WHERE project_id=? AND kind='agent' AND mode='rw' AND id<? AND state='succeeded' AND metadata ->> 'commit'=? LIMIT 2",
    [project, row.id, ref.toLowerCase()]
  );
  return rows.length === 1 ? rows[0].id : undefined;
}

/** A review or fix continues its source even if the checkout is a temporary
 * candidate on the landing branch.
 * @param {ServiceDeps['store']} store - Job history
 * @param {Project} project - Repository
 * @param {Row} row - Current hop
 * @returns {Promise<{from?:string,base?:string}>} Next job or terminal branch */
async function step(store, project, row) {
  if (row.kind === 'review' || row.review_root) {
    return { from: row.parent_id ?? row.review_root };
  }
  if (row.continues) {
    return { from: row.continues };
  }
  if (!row.base_ref && row.parent_id) {
    return { from: row.parent_id };
  }
  const ref = branchName(row.base_ref ?? project.defaultBranch ?? '');
  if (
    revision.test(ref) ||
    jobBranch.test(ref) ||
    ref.startsWith('vespiary-j_')
  ) {
    const from = await sourceOf(store, project.id, row, ref);
    return { from };
  }
  if (ref.startsWith('refs/') || ref === 'HEAD') {
    return {};
  }
  return namedBase(store, project, row.id, ref);
}

/** A custom work branch has no embedded job id. Only earlier work in
 * this repository can have supplied the checkout.
 * @param {ServiceDeps['store']} store - Job history
 * @param {Project} project - Repository
 * @param {string} id - Job built on the ref
 * @param {string} ref - Normalized name
 * @returns {Promise<{from?:string,base?:string}>} A branch or a unique source */
async function namedBase(store, project, id, ref) {
  if (ref === project.defaultBranch) {
    return { base: ref };
  }
  const sources = await store.all(
    "SELECT id FROM jobs WHERE project_id=? AND branch=? AND id<? AND kind='agent' AND mode='rw' AND state='succeeded' LIMIT 2",
    [project.id, ref, id]
  );
  if (!sources.length) {
    return { base: ref };
  }
  return sources.length === 1 ? { from: sources[0].id } : {};
}

/** Resolve from stored work, never from a review's pinned SHA or a caller's
 * targetBranch metadata. Batch the common case of displaying a whole queue.
 * @param {Pick<ServiceDeps,'store'>} deps - Job history
 * @param {Project} project - Repository and default branch
 * @param {string[]} ids - Work or reviews
 * @returns {Promise<Map<string,string>>} Known branches only */
export async function workBases({ store }, project, ids) {
  const bases = new Map();
  const pending = new Map(ids.map(id => [id, id]));
  const seen = new Set();
  while (pending.size) {
    const keys = [...new Set(pending.values())];
    const rows = new Map();
    for (let i = 0; i < keys.length; i += DELETE_CHUNK) {
      const chunk = keys.slice(i, i + DELETE_CHUNK);
      const jobs = await store.all(
        `SELECT id,kind,base_ref,parent_id,review_root,
        (SELECT related_id FROM job_relations WHERE job_id=jobs.id AND relation IN ('followUpOf','fixOf') LIMIT 1) AS continues,
        (SELECT related_id FROM job_relations WHERE job_id=jobs.id AND relation='rerunOf' LIMIT 1) AS rerun
        FROM jobs WHERE project_id=? AND id IN ${sqlList(chunk)}`,
        [project.id, ...chunk]
      );
      for (const row of jobs) {
        rows.set(row.id, row);
      }
    }
    const current = new Map(pending);
    pending.clear();
    for (const [id, key] of current) {
      const row = rows.get(key);
      const hop = JSON.stringify([id, key]);
      if (!row || seen.has(hop)) {
        continue;
      }
      seen.add(hop);
      const { from, base } = await step(store, project, row);
      if (from) {
        pending.set(id, from);
      }
      if (base) {
        bases.set(id, base);
      }
    }
  }
  return bases;
}

/** @param {string|undefined} base - Resolved branch
 * @param {string[]} served - Configured branches
 * @returns {string|undefined} Why review ends without queue work */
export function outsideQueue(base, served) {
  if (!base) {
    return 'The branch this work was built for is unknown. It will not join the merge queue automatically.';
  }
  if (!served.includes(base)) {
    return `Built for ${base}. The merge queue does not serve this branch.`;
  }
}

/** @param {string|undefined} base - Resolved branch
 * @param {string} target - Landing branch
 * @returns {string|undefined} Warning for a cross-branch landing */
export function branchWarning(base, target) {
  if (base !== target) {
    const source = base
      ? `Built for ${base}`
      : 'The original branch is unknown';
    return `${source}. Landing on ${target} requires a person to approve this candidate.`;
  }
}
