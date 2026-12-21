import { scrubText } from '#core/scrub.mjs';

import { toJob } from '../job-model.mjs';
import { lockJob } from '../queue/rows.mjs';
import { fromJson } from '../utils.mjs';
import { policyFor } from './policy.mjs';
import { save } from './state.mjs';

/** @import {Context,Deps,Series} from './autopilot.mjs' */
const recoveryWindowMs = 180000;

/** @import {Job} from '../types.d.ts' */

/** @param {Context} ctx - Current work */
export function needsPublication({ work, project, policy }) {
  return (
    policy.convergence === 'converge' &&
    project.pushBranches &&
    work.state === 'succeeded' &&
    work.metadata.pushed === false &&
    Boolean(work.pushError || work.metadata.commits)
  );
}

/** @param {Deps} deps - Services
 * @param {string} id - Work item
 * @param {string} node - Node with the saved object */
async function claim(deps, id, node) {
  const row = await lockJob(deps, id);
  if (!['pending', 'fixing'].includes(row.review_status)) {
    return;
  }
  const root = toJob(row);
  /** @type {Series} */
  const data = fromJson(row.review_data, {});
  const ctx = await publicationContext(deps, root, data);
  const { work, policy } = ctx;
  if (
    !policy.enabled ||
    policy.paused ||
    work.leaseNode !== node ||
    !needsPublication(ctx)
  ) {
    return;
  }
  const previous =
    data.publication?.workId === work.id ? data.publication : undefined;
  const now = deps.clock.now();
  if (previous && previous.next > now) {
    return;
  }
  if (previous && previous.attempts >= 2) {
    return save(
      ctx,
      'stuck',
      `Could not publish ${work.branch} after two retries. ${savedCommit(work)} ${work.pushError ?? 'See the job result.'}`
    );
  }
  const attempts = (previous?.attempts ?? 0) + 1;
  data.publication = {
    workId: work.id,
    attempts,
    next: now + 15000 * 2 ** (attempts - 1),
  };
  await save(
    ctx,
    row.review_status,
    `Retrying publication for ${work.branch} (${attempts}/2).`
  );
  return work.id;
}

/** Retry from the node that owns the clone. The push uses its normal branch
 * policy, repository identity and saved commit checks outside the series lock.
 * @param {Deps} deps - Review services
 * @param {string} node - Current node
 * @param {(id:string)=>Promise<Job>} push - Normal publication path */
export async function recoverPushes(deps, node, push) {
  const rows = await deps.store.all(
    "SELECT id FROM jobs WHERE review_status IN ('pending','fixing')"
  );
  for (const { id } of rows) {
    try {
      const job = await deps.tx.run(() => claim(deps, id, node));
      if (job) {
        await push(job);
      }
    } catch (error) {
      deps.log.warn(
        { jobId: id, error: scrubText(String(error)) },
        'Review publication retry failed'
      );
    }
  }
}

/** @param {Deps} deps - Services
 * @param {Job} root - Locked work item
 * @param {Series} data - Stored state */
async function publicationContext(deps, root, data) {
  let work = root;
  if (data.workId !== root.id) {
    const row = await lockJob(deps, data.workId);
    work = toJob(row);
  }
  const project = await deps.projects.get(work.projectId, { idOnly: true });
  const policy = await policyFor(deps.settings, project);
  policy.convergence = data.policy ?? policy.convergence;
  return { deps, root, work, project, policy, data };
}

/** Bound the time spent waiting for the node with the saved object.
 * @param {Context} ctx - Locked work item */
export function waitForPublication(ctx) {
  const { work, deps, data } = ctx;
  const previous =
    data.publication?.workId === work.id ? data.publication : undefined;
  const after = previous?.next ?? work.finishedAt ?? work.updatedAt;
  if (deps.clock.now() > after + recoveryWindowMs) {
    return save(
      ctx,
      'stuck',
      `Could not publish ${work.branch}. ${savedCommit(work)}`
    );
  }
}

/** @param {Job} work - Work holding the saved object */
const savedCommit = work =>
  `Recovery requires the saved commit ${work.metadata.commit} on node ${work.leaseNode ?? 'unknown'}.`;

/** Retire a queued continuation when its only copy of the input has been
 * unreachable for a full recovery window.
 * @param {Context} ctx - Locked series
 * @param {Job} child - Locked continuation
 * @param {Job} source - Work holding its input */
export async function expireLocalContinuation(ctx, child, source) {
  const { deps, policy } = ctx;
  const node = child.nodeAffinity;
  if (
    policy.convergence !== 'converge' ||
    child.state !== 'queued' ||
    !node ||
    source.leaseNode !== node ||
    source.metadata.pushed ||
    !source.metadata.commit
  ) {
    return false;
  }
  const heartbeat = await deps.store.get(
    'SELECT last_seen_at FROM nodes WHERE id=?',
    [node]
  );
  const after = Math.max(child.updatedAt, Number(heartbeat?.last_seen_at ?? 0));
  if (deps.clock.now() <= after + recoveryWindowMs) {
    return false;
  }
  const reason = `The ${child.kind === 'review' ? 'review' : 'fix'} could not start. ${savedCommit(source)}`;
  await deps.queue.cancel(child.id, { by: 'review-autopilot', reason });
  await save(ctx, 'stuck', reason);
  return true;
}

/** @param {Context} ctx - Locked series waiting for a fix */
export async function expireLocalFix(ctx) {
  const { deps, work } = ctx;
  if (work.state === 'queued' && work.nodeAffinity && work.parentId) {
    const row = await deps.store.get('SELECT * FROM jobs WHERE id=?', [
      work.parentId,
    ]);
    if (row) {
      await expireLocalContinuation(ctx, work, toJob(row));
    }
  }
}
