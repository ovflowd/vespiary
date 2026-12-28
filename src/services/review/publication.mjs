import { hasErrorCode } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';
import { fromJson, toJson } from '#store/columns.mjs';
import { sqlList } from '#store/sql.mjs';

import { toJob } from '../job-model.mjs';
import { pushesBranches } from '../project-model.mjs';
import { holdsOnlyCopy } from '../queue/job-node.mjs';
import { lockJob } from '../queue/rows.mjs';
import { policyFor } from './policy.mjs';
import { isPushing, publicationPass } from './publication-pass.mjs';
import { save } from './state.mjs';

/** @import {Context,Deps,Series} from './autopilot.mjs' */
// Once a review is attached, consume its verdict even if pushing resumes.
const publicationStages = ['pending', 'fixing'];
const recoveryWindowMs = 180000;
const loginRetryMs = 300000;

/** @import {Job} from '../types.d.ts' */
/** @import { Row, RunResult } from '#store/types.d.ts' */

/**
 * @param {Context} ctx - Current work
 * @returns {Promise<boolean>} Whether an unpushed result must be published first.
 */
export async function needsPublication({ deps, root, work, project }) {
  if (
    !publicationStages.includes(root.autopilot?.status ?? '') ||
    work.metadata.pushSkipped === 'project-disabled' ||
    work.pushSkipped === 'project-disabled' ||
    work.state !== 'succeeded' ||
    work.metadata.pushed !== false ||
    !(work.pushError || work.metadata.commits)
  ) {
    return false;
  }
  const node = await nodeState(deps, work.leaseNode);
  return pushesBranches(project, node.role ?? 'standalone');
}

/** @param {Context} ctx - Current work
 * @returns {Series['publication']} Earlier attempts to publish it */
const lastAttempt = ({ data, work }) =>
  data.publication?.workId === work.id ? data.publication : undefined;

/** A node can move to another daemon while the first one still pushes.
 * @param {Deps} deps - Services
 * @param {Series['publication']} previous - Earlier attempts
 * @returns {Promise<boolean>} Whether the next one is not due */
async function stillWaiting(deps, previous) {
  if (!previous) {
    return false;
  }
  if (previous.next > deps.clock.now()) {
    return true;
  }
  if (!previous.pass) {
    return false;
  }
  const pushing = await isPushing(deps, previous.pass);
  return pushing;
}

/** @param {Deps} deps - Services
 * @param {string} id - Work item
 * @param {{reachable:(id:string|null)=>boolean,pass:string}} by - Locally
 * reachable nodes and the pass that asks
 * @returns {Promise<string | void>} The work to push, or nothing when there is
 * none to claim.
 */
async function claim(deps, id, { reachable, pass }) {
  const row = await lockJob(deps, id);
  if (!publicationStages.includes(row.review_status)) {
    return;
  }
  const root = toJob(row);
  /** @type {Series} */
  const data = fromJson(row.review_data, {});
  const ctx = await publicationContext(deps, root, data);
  const { work, policy } = ctx;
  if (!policy.enabled || policy.paused || !reachable(work.leaseNode)) {
    return;
  }
  const needed = await needsPublication(ctx);
  if (!needed) {
    return;
  }
  const previous = lastAttempt(ctx);
  const waits = await stillWaiting(deps, previous);
  if (waits) {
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
  data.publication = {
    workId: work.id,
    attempts,
    next: deps.clock.now() + backoff(attempts),
    pass,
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
  return work.id;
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

/** @param {number} attempts - Attempts made
 * @returns {number} How long the next one waits */
const backoff = attempts => 15000 * 2 ** (attempts - 1);

/** Schedule what follows a failed attempt, counted from its end. Without a
 * working login or host nobody judged the branch, so that attempt does not count
 * and the push happens once they work again.
 * @param {Deps} deps - Services
 * @param {string} id - Series
 * @param {{workId:string,unavailable:boolean}} attempt - Work holding the saved
 * object, and whether it was never judged */
async function postpone(deps, id, { workId, unavailable }) {
  const row = await lockJob(deps, id);
  /** @type {Series} */
  const data = fromJson(row.review_data, {});
  if (data.publication?.workId !== workId) {
    return;
  }
  const attempts = data.publication.attempts - (unavailable ? 1 : 0);
  const wait = unavailable ? loginRetryMs : backoff(attempts);
  data.publication = {
    workId,
    attempts,
    next: deps.clock.now() + wait,
    waiting: unavailable || undefined,
  };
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
    `SELECT id FROM jobs WHERE review_status IN ${sqlList(publicationStages)}`,
    publicationStages
  );
  const pass = publicationPass(deps);
  try {
    await retry(deps, rows, {
      reachable,
      pass: pass.id,
      /** From the first push on, others can wait behind it.
       * @param {string} id - Saved work
       * @returns {Promise<Job>} The push */
      push: async id => {
        await pass.hold();
        return push(id);
      },
    });
  } finally {
    await pass.end();
  }
}

/** @param {Deps} deps - Services
 * @param {Row[]} rows - Series that may wait for a push
 * @param {{reachable:(id:string|null)=>boolean,pass:string,push:(id:string)=>Promise<Job>}} how - Where and how */
async function retry(deps, rows, { push, ...by }) {
  for (const row of rows) {
    const id = String(row.id);
    try {
      const job = await deps.tx.run(() => claim(deps, id, by));
      if (job) {
        await push(job).catch(async error => {
          const unavailable = hasErrorCode(error, 'E_UNAVAILABLE');
          await deps.tx.run(() =>
            postpone(deps, id, { workId: job, unavailable })
          );
          throw error;
        });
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
  // A retry that is under way, or waits for one, has not been waited for.
  const pushing = await isPushing(deps);
  if (pushing) {
    return;
  }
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
    source.metadata.pushed ||
    !source.metadata.commit
  ) {
    return false;
  }
  // A job that changed nothing may have started at a commit the host has.
  if (source.metadata.commits === 0) {
    const local = await holdsOnlyCopy(deps, source);
    if (!local) {
      return false;
    }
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
