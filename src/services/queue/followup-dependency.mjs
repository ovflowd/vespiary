import { fromJson, toJson } from '#store/columns.mjs';

import { toJob } from '../job-model.mjs';
import { sha } from '../review/verdict.mjs';
import { fixBase, fixReserved, inheritContext } from './continuation.mjs';
import { parkTarget } from './failure.mjs';
import { holdsOnlyCopy } from './job-node.mjs';
import { syncSentinel } from './job-waits.mjs';
import { schedulingMetadata } from './metadata.mjs';
import { possibleTarget } from './node-target.mjs';
import { findLockedJob } from './rows.mjs';

/** @import {QueueDeps,ServiceDeps} from '../types.d.ts' */
/** @import {Row} from '#store/types.d.ts' */

/** Record trusted lineage and keep an unfinished source out of the lease queue.
 * Older schedulers honor available_at during a rolling upgrade.
 * @param {ServiceDeps} deps - Enqueue transaction
 * @param {string} job - New fix job
 * @param {string} [root] - Earlier fix's review root */
export async function markFollowupFix(deps, job, root) {
  await deps.store.run(
    'UPDATE jobs SET followup_fix=1, followup_wait_for=?, available_at=? WHERE id=?',
    [root ?? null, root ? 8640000000000000 : null, job]
  );
  await syncSentinel(deps, job);
}

/** @param {QueueDeps} deps - Lease transaction
 * @param {Row} root - Locked earlier fix
 * @returns {Promise<Row|undefined>} Its latest review round */
async function finalWork({ store }, root) {
  const id = fromJson(root.review_data, {}).workId ?? root.id;
  return id === root.id
    ? root
    : store.get(
        'SELECT * FROM jobs WHERE id=? AND review_root=? AND project_id=?',
        [id, root.id, root.project_id]
      );
}

/** @param {QueueDeps} deps - Lease transaction
 * @param {Row} row - Waiting continuation
 * @param {Row} root - Locked earlier fix */
async function pin(deps, row, root) {
  const current = await finalWork(deps, root);
  if (
    !current ||
    current.state !== 'succeeded' ||
    current.mode !== 'rw' ||
    current.branch !== root.branch
  ) {
    await parkTarget(
      deps,
      row,
      'The earlier fix has no usable final commit. Finish it and retry.'
    );
    return;
  }
  const work = toJob(current);
  const commit = sha.safeParse(work.metadata.commit);
  if (!commit.success) {
    await parkTarget(
      deps,
      row,
      'The earlier fix has no usable final commit. Finish it and retry.'
    );
    return;
  }
  const local = await holdsOnlyCopy(deps, work);
  const metadata = schedulingMetadata(row);
  const chosen = metadata.keptForCommit === true ? null : row.node_affinity;
  const node = local ? work.leaseNode : chosen;
  if (local && (!node || (chosen && chosen !== node))) {
    await parkTarget(
      deps,
      row,
      'The earlier fix must be published before this job can run on a different node.'
    );
    return;
  }
  const target = await possibleTarget(deps, row, node);
  if (!target) {
    await parkTarget(
      deps,
      row,
      'No compatible provider or model can run where the earlier fix is saved.'
    );
    return;
  }
  await savePin(deps, row, {
    work,
    node,
    target,
    commit: commit.data,
    kept: local && !chosen,
  });
}

/** @param {QueueDeps} deps - Lease transaction
 * @param {Row} row - Waiting continuation
 * @param {{work:ReturnType<typeof toJob>,node:string|null,target:NonNullable<Awaited<ReturnType<typeof possibleTarget>>>,commit:string,kept:boolean}} source - Verified source and its routing */
async function savePin(deps, row, { work, node, target, commit, kept }) {
  const { store, clock, tx } = deps;
  const metadata = {
    ...schedulingMetadata(row),
    fixOf: work.id,
    fixBranch: work.branch,
    fixCommit: commit,
    keptForCommit: kept || undefined,
  };
  await inheritContext(deps, row.id, new Set([work.id]));
  if (work.id !== row.parent_id) {
    await store.run(
      "UPDATE job_relations SET related_id=? WHERE job_id=? AND related_id=? AND relation='fixOf'",
      [work.id, row.id, row.parent_id]
    );
  }
  await store.run(
    `UPDATE jobs SET parent_id=?, base_ref=?, node_affinity=?, model=?, effort=?,
     node_targets=?, metadata=?, followup_wait_for=NULL, available_at=NULL, updated_at=? WHERE id=?`,
    [
      work.id,
      fixBase(work) ?? row.base_ref,
      node,
      target.model,
      target.effort,
      target.node_targets,
      toJson(metadata),
      clock.now(),
      row.id,
    ]
  );
  await syncSentinel(deps, row.id);
  await tx.append(
    'job.updated',
    { kind: 'job', id: row.id },
    { projectId: row.project_id }
  );
}

/** Bind waiting continuations under the same reservation as ordinary fixes.
 * @param {QueueDeps} deps - Lease transaction */
export async function resolveFollowupDependencies(deps) {
  const { store } = deps;
  const ready = await store.all(
    // The earlier fix is found by its id. Joined by project and state as well,
    // SQLite reads all finished jobs of the project for each waiting one.
    `SELECT j.id AS job_id,j.followup_wait_for AS root_id FROM jobs j
     WHERE j.state='queued' AND j.followup_wait_for IS NOT NULL AND 'succeeded'=(
       SELECT r.state FROM jobs r WHERE r.id=j.followup_wait_for AND r.project_id=j.project_id
     ) ORDER BY root_id,j.id`
  );
  for (const { job_id, root_id } of ready) {
    const root = await findLockedJob(deps, root_id);
    if (root?.state !== 'succeeded' || fixReserved(root)) {
      continue;
    }
    const row = await findLockedJob(deps, job_id);
    if (row?.state === 'queued' && row.followup_wait_for === root_id) {
      await pin(deps, row, root);
    }
  }
}
