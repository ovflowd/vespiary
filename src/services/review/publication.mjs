import { MINUTE_MS } from '#core/constants.mjs';
import { hasErrorCode } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';
import { fromJson, toJson } from '#store/columns.mjs';

import { toJob } from '../job-model.mjs';
import { sourceAvailable } from '../queue/job-node.mjs';
import { lockJob } from '../queue/rows.mjs';
import { policyFor } from './policy.mjs';
import { save } from './state.mjs';

/** @import {Context,Deps,Series} from './autopilot.mjs' */
// Allow for packing, transfer and push, as for a member push request.
const claimMs = 30 * MINUTE_MS;
const recoveryWindowMs = 180000;
const loginRetryMs = 300000;

/** @import {Job} from '../types.d.ts' */
/** @import { RunResult } from '#store/types.d.ts' */

/**
 * @param {Context} ctx - Current work
 * @returns {boolean} Whether an unpushed result must be published first.
 */
export function needsPublication({ work, project, policy }) {
  return (
    policy.convergence === 'converge' &&
    project.pushBranches &&
    work.state === 'succeeded' &&
    work.metadata.pushed === false &&
    Boolean(work.pushError || work.metadata.commits)
  );
}

/** @param {Context} ctx - Current work
 * @returns {Series['publication']} Earlier attempts to publish it */
const lastAttempt = ({ data, work }) =>
  data.publication?.workId === work.id ? data.publication : undefined;

/** @param {Deps} deps - Services
 * @param {string} id - Work item
 * @param {(id:string|null)=>boolean} reachable - Locally reachable nodes
 * @returns {Promise<{workId:string,claimedUntil:number} | void>} The work to push, or nothing when there is
 * none to claim.
 */
async function claim(deps, id, reachable) {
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
    !reachable(work.leaseNode) ||
    !needsPublication(ctx)
  ) {
    return;
  }
  const previous = lastAttempt(ctx);
  const now = deps.clock.now();
  if (previous && previous.next > now) {
    return;
  }
  if (previous && previous.attempts >= 2) {
    const saved = await savedCommit(deps, work);
    return save(
      ctx,
      'stuck',
      `Could not publish ${work.branch} after two retries. ${saved} ${work.pushError ?? 'See the job result.'}`
    );
  }
  const attempts = (previous?.attempts ?? 0) + 1;
  const attempt = { workId: work.id, claimedUntil: now + claimMs };
  data.publication = {
    ...attempt,
    attempts,
    // Older members also honor next, so they cannot race the active push.
    next: attempt.claimedUntil,
  };
  // The owner already knows that this push waits for a login.
  if (previous?.waiting) {
    await saveQuietly(deps, id, data);
  } else {
    await save(
      ctx,
      row.review_status,
      `Retrying publication for ${work.branch} (${attempts}/2).`
    );
  }
  return attempt;
}

/** Store a retry without another audit entry or alert.
 * @param {Deps} deps - Services
 * @param {string} id - Locked series
 * @param {Series} data - Publication state
 * @returns {Promise<RunResult>} The write result.
 */
const saveQuietly = (deps, id, data) =>
  deps.store.run('UPDATE jobs SET review_data=? WHERE id=?', [
    toJson(data),
    id,
  ]);

/** Release only our claim. A missing login or unavailable host does not
 * count as a failed push.
 * @param {Deps} deps - Services
 * @param {string} id - Series
 * @param {{workId:string,claimedUntil:number}} attempt - Claimed publication
 * @param {boolean} waiting - Whether to wait for a login
 */
async function finishClaim(deps, id, attempt, waiting) {
  const row = await lockJob(deps, id);
  /** @type {Series} */
  const data = fromJson(row.review_data, {});
  const current = data.publication;
  if (
    data.workId !== attempt.workId ||
    current?.workId !== attempt.workId ||
    current.claimedUntil !== attempt.claimedUntil
  ) {
    return;
  }
  delete current.claimedUntil;
  if (waiting) {
    current.attempts -= 1;
    current.next = deps.clock.now() + loginRetryMs;
    current.waiting = true;
  } else {
    const started = attempt.claimedUntil - claimMs;
    current.next = Math.max(
      started + 15000 * 2 ** (current.attempts - 1),
      deps.clock.now()
    );
  }
  await saveQuietly(deps, id, data);
}

/** Retry locally or through a satellite tunnel. The push uses its normal branch
 * policy, repository identity and saved commit checks outside the series lock.
 * @param {Deps} deps - Review services
 * @param {string|((id:string)=>boolean)} node - Current node or reachable clones
 * @param {(id:string)=>Promise<Job>} push - Normal publication path */
export async function recoverPushes(deps, node, push) {
  /** @type {(id:string|null)=>boolean} */
  const reachable = id =>
    Boolean(id && (typeof node === 'string' ? id === node : node(id)));
  const rows = await deps.store.all(
    "SELECT id FROM jobs WHERE review_status IN ('pending','fixing')"
  );
  for (const { id } of rows) {
    try {
      const attempt = await deps.tx.run(() => claim(deps, id, reachable));
      if (attempt) {
        let waiting = false;
        try {
          await push(attempt.workId);
        } catch (error) {
          waiting = hasErrorCode(error, 'E_UNAVAILABLE');
          throw error;
        } finally {
          await deps.tx.run(() => finishClaim(deps, id, attempt, waiting));
        }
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
 * @param {Series} data - Stored state
 * @returns {Promise<Context>} The series context with its pinned convergence
 * mode.
 */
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

/** @param {Deps} deps - Services
 * @param {string|null} id - Node
 * @returns {Promise<{name?:string,role?:string,seen:number}>} When it last reported */
async function nodeState({ store }, id) {
  const row = await store.get(
    'SELECT name,role,last_seen_at FROM nodes WHERE id=?',
    [id]
  );
  return {
    name: row?.name,
    role: row?.role,
    seen: Number(row?.last_seen_at ?? 0),
  };
}

/** Bound the time spent waiting for the node with the saved object. One slow
 * push can hold up the others of a node that is there. A satellite never
 * pushes by itself, so waiting for one is no use.
 * @param {Context} ctx - Locked work item
 * @returns {Promise<void>} Settles after marking the series stuck if the wait
 * expired.
 */
export async function waitForPublication(ctx) {
  const { work, deps } = ctx;
  const previous = lastAttempt(ctx);
  const node = await nodeState(deps, work.leaseNode);
  const after = Math.max(
    previous?.next ?? work.finishedAt ?? work.updatedAt,
    node.role === 'satellite' ? 0 : node.seen
  );
  if (deps.clock.now() > after + recoveryWindowMs) {
    const saved = await savedCommit(deps, work);
    return save(ctx, 'stuck', `Could not publish ${work.branch}. ${saved}`);
  }
}

/**
 * @param {Deps} deps - Services
 * @param {Job} work - Work holding the saved object
 * @returns {Promise<string>} Instructions to recover the unpublished commit.
 */
const savedCommit = async (deps, work) => {
  const id = work.leaseNode?.trim() || work.nodeAffinity || 'unknown';
  const { name } = await nodeState(deps, id);
  return `Recovery requires the saved commit ${work.metadata.commit} on node ${name?.trim() || id}.`;
};

/** Retire a queued continuation when its only copy of the input has been
 * unreachable for a full recovery window.
 * @param {Context} ctx - Locked series
 * @param {Job} child - Locked continuation
 * @param {Job} source - Work holding its input
 * @returns {Promise<boolean>} Whether the continuation was retired.
 */
export async function expireLocalContinuation(ctx, child, source) {
  const { deps, policy } = ctx;
  const node = child.nodeAffinity;
  if (
    policy.convergence !== 'converge' ||
    child.state !== 'queued' ||
    !node ||
    source.leaseNode !== node ||
    !source.metadata.commit
  ) {
    return false;
  }
  const available = await sourceAvailable(deps, source);
  if (available) {
    return false;
  }
  const { seen } = await nodeState(deps, node);
  const after = Math.max(child.updatedAt, seen);
  if (deps.clock.now() <= after + recoveryWindowMs) {
    return false;
  }
  const saved = await savedCommit(deps, source);
  const reason = `The ${child.kind === 'review' ? 'review' : 'fix'} could not start. ${saved}`;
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
