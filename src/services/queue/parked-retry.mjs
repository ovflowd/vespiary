import { DAY_MS, HOUR_MS } from '#core/constants.mjs';
import { conflict, hasErrorCode } from '#core/errors.mjs';
import { fromJson, toJson } from '#store/columns.mjs';
import { sqlList } from '#store/sql.mjs';

import { WORK_TRIES } from '../constants.mjs';
import { setValue } from '../kv.mjs';
import { list } from '../nodes.mjs';
import { agentHeld, limitTries, takeTry } from './agent-tries.mjs';
import { resume } from './control.mjs';
import { holdReason, liveNodes, providerLimits } from './holds.mjs';
import { assertReleasable } from './job-waits.mjs';
import { matching } from './node-match.mjs';
import { retryCause } from './retry-cause.mjs';
import { lockSeriesJob, lockProject } from './rows.mjs';
import { snapshotOf } from './snapshot.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Actor, Job, QueueDeps, ReleaseOptions } from '../types.d.ts' */

const DAILY = 5;
const namespace = 'queue.parked-retries';
const transient = new Set([
  'lost connection to a runner',
  'provider limit',
  'provider outage',
  'network failure',
]);

/** @param {QueueDeps} deps - Queue
 * @param {string[]} [ids] - Visible jobs, or the oldest eligible snapshots for a sweep
 * @returns {Promise<Row[]>} Jobs together with work and project budgets */
async function snapshots({ store }, ids) {
  return store.all(
    `SELECT j.id, j.project_id, j.state, j.updated_at, j.metadata, j.error, j.failure_kind,
      j.kind, j.mode, j.created_by, j.parent_id, j.review_root, j.followup_wait_for,
      j.labels, j.node_affinity, j.provider, j.model, j.effort, j.node_targets, j.account_id,
      j.available_at, j.created_at, root.metadata AS root_metadata, root.review_status AS series_status,
      root.review_data AS series_data, k.value AS recent,
      CASE WHEN EXISTS (SELECT 1 FROM job_waits w WHERE w.job_id=j.id AND w.done_at IS NULL)
        OR EXISTS (SELECT 1 FROM requests r WHERE r.job_id=j.id AND r.kind<>'info' AND
          (r.status='open' OR r.close_reason='obsolete'))
        OR EXISTS (SELECT 1 FROM approvals a WHERE a.state IN ('pending','denied') AND
          (a.job_id IN (j.id,root.id) OR (a.job_id IS NULL AND a.requester_id IN
            (SELECT t.id FROM api_tokens t WHERE t.scope='job:' || j.id))))
        OR EXISTS (SELECT 1 FROM review_extensions e WHERE e.job_id=root.id AND e.cancelled_at IS NOT NULL)
        THEN 1 ELSE 0 END AS waiting
    FROM jobs j LEFT JOIN jobs root ON root.id=COALESCE(j.review_series_id,j.id)
    LEFT JOIN kv k ON k.namespace=? AND k.key=j.project_id
    WHERE j.state='parked' ${ids ? `AND j.id IN ${sqlList(ids)}` : ''}
    ORDER BY j.updated_at,j.id`,
    [namespace, ...(ids ?? [])]
  );
}

/** @param {Row} row - Job with its review loop
 * @returns {boolean} Whether a decision, a different round or an existing retry owns it */
function seriesHeld(row) {
  const data = fromJson(row.series_data, {});
  if (data.dismissed || data.landed || data.retryAt || data.approvalId) {
    return true;
  }
  if (!row.series_status) {
    return false;
  }
  if (
    ![
      'reviewing',
      'fixing',
      'triage',
      'tie-break',
      'fix failed',
      'review failed',
    ].includes(row.series_status)
  ) {
    return true;
  }
  return ![data.workId, data.reviewId, data.triageId].includes(row.id);
}

/** @param {Row} row - Parked snapshot
 * @param {Row} meta - Scheduling metadata
 * @returns {string|undefined} What prevents a retry */
function heldReason(row, meta) {
  if (
    Number(row.waiting) ||
    meta.runnerHold ||
    meta.parkReason === 'approval'
  ) {
    return 'No automatic retry while a person needs to answer.';
  }
  if (meta.parkReason === 'held') {
    return 'On hold until someone resumes this job.';
  }
  if (seriesHeld(row)) {
    return 'No automatic retry while the review series is on hold or has moved on.';
  }
}

/** @param {Row} row - Snapshot with budgets
 * @param {number} hours - Quiet interval
 * @param {number} now - Store clock
 * @returns {{note:string,at?:number,cause?:string,recent?:number[],offered?:boolean}} Decision and explanation */
function plan(row, hours, now) {
  const meta = fromJson(row.metadata, {});
  const cause = retryCause(row);
  const tried = Array.isArray(meta.parkedRetries) ? meta.parkedRetries : [];
  if (cause && tried.includes(cause)) {
    return {
      note: `Vespiary tried again but the same problem kept this job parked (${cause}).`,
    };
  }
  if (!hours) {
    return { note: 'Automatic retries are off.' };
  }
  const hold = heldReason(row, meta);
  if (hold) {
    return { note: hold };
  }
  if (!cause) {
    return { note: 'No automatic retry. This failure needs investigation.' };
  }
  const root = fromJson(row.root_metadata, null);
  if (
    !root ||
    tried.length >= WORK_TRIES ||
    root.agentTries?.used >= WORK_TRIES
  ) {
    return { note: 'No automatic tries remain for this work.' };
  }
  const recent = fromJson(row.recent, []).filter(
    (/** @type {number} */ at) => at > now - DAY_MS
  );
  const quiet = Number(row.updated_at) + hours * HOUR_MS;
  const at = Math.max(quiet, recent.length >= DAILY ? recent[0] + DAY_MS : 0);
  const offered = meta.retryOffered === Number(row.updated_at);
  const note = retryNote({ at, now, quiet, offered, cause });
  return { note, at, cause, recent, offered };
}

/** @param {{at:number,now:number,quiet:number,offered:boolean,cause:string}} status - Timing and eligibility
 * @returns {string} Queue and job explanation */
function retryNote({ at, now, quiet, offered, cause }) {
  if (at > now) {
    return at > quiet
      ? 'Project retry limit reached. Next review'
      : 'Retry considered after';
  }
  if (offered) {
    return 'Offered to the orchestrator. It will retry only if likely to succeed.';
  }
  return transient.has(cause)
    ? 'Waiting for an available runner and provider to retry.'
    : 'Waiting for the orchestrator to consider a retry.';
}

/** @param {QueueDeps} deps - Queue
 * @param {Row} row - Parked job
 * @returns {Promise<boolean>} Whether this job could run now */
async function canRetryNow(deps, row) {
  const nodes = await list(deps);
  const now = deps.clock.now();
  const live = liveNodes(nodes, now);
  if (!matching(live, row).length) {
    return false;
  }
  const { review, fallbacks } = await deps.settings.get('swarm');

  const snapshot = await snapshotOf(deps, nodes, [row]);
  const limits = await providerLimits(snapshot, now);
  const hold = await holdReason(
    snapshot,
    row,
    { nodes, live },
    {
      ...limits,
      now,
      fallbacks,
      paused: review.paused,
    }
  );
  return !hold;
}

/** @param {QueueDeps} deps - Queue
 * @param {Job[]} jobs - Visible page to annotate */
export async function explainRetries(deps, jobs) {
  const parked = new Map(
    jobs.filter(j => j.state === 'parked').map(j => [j.id, j])
  );
  if (!parked.size) {
    return;
  }
  const { parkedRetryHours } = await deps.settings.get('swarm');
  const now = deps.clock.now();
  const rows = await snapshots(deps, [...parked.keys()]);
  for (const row of rows) {
    const { note, at } = plan(row, parkedRetryHours, now);
    const job = parked.get(row.id);
    if (job) {
      job.retryPlan = { note, at: at && at > now ? at : undefined };
    }
  }
}

/** @param {QueueDeps} deps - Queue
 * @param {string} id - Job
 * @param {Actor} actor - Orchestrator
 * @param {ReleaseOptions} options - Requested overrides
 * @returns {Promise<Job>} Queued job */
export async function agentResume(deps, id, actor, options) {
  const row = await deps.store.get(
    'SELECT state,metadata FROM jobs WHERE id=?',
    [id]
  );
  if (row?.state === 'parked' && !agentHeld(row)) {
    if (
      options.accountId !== undefined ||
      options.accountFailover !== undefined
    ) {
      throw conflict('Automatic retries keep the original account settings.');
    }
    return retryParked(deps, id, actor);
  }
  return limitTries(deps, id, () => resume(deps, id, actor, options));
}

/** @param {QueueDeps} deps - Queue
 * @param {string} id - Parked job
 * @param {Actor} actor - Caller
 * @param {boolean} [fallback] - Leader without an orchestrator
 * @returns {Promise<Job>} Resumed job */
function retryParked(deps, id, actor, fallback = false) {
  return deps.tx.run(async () => {
    const locked = await lockSeriesJob(deps, id);
    await assertReleasable(deps, locked, {});
    await lockProject(deps, locked.project_id);
    const { parkedRetryHours } = await deps.settings.get('swarm');
    const [row] = await snapshots(deps, [id]);
    const now = deps.clock.now();
    const verdict = row && plan(row, parkedRetryHours, now);
    if (
      !row ||
      !verdict?.cause ||
      !verdict.recent ||
      !verdict.at ||
      verdict.at > now ||
      (fallback
        ? verdict.offered || !transient.has(verdict.cause)
        : !verdict.offered)
    ) {
      throw conflict('This job is not available for automatic retry.');
    }
    const available = await canRetryNow(deps, row);
    if (!available) {
      throw conflict('No runner or provider is ready.');
    }
    const root = await takeTry(deps, id, true);
    if (!root) {
      throw conflict('No tries remain for this work.');
    }
    await setValue(deps, {
      namespace,
      key: row.project_id,
      value: [...verdict.recent, now],
    });
    return resume(deps, id, actor, { retryCause: verdict.cause });
  });
}

/** @typedef {{row:Row,cause:string}} Offer */
/** @typedef {(offers:string[])=>Promise<void>} Wake */

/** Record the offers with the durable wake. A busy session or a new leader
 * can then deliver the same message without another sweep offering it again.
 * @param {QueueDeps} deps - Queue
 * @param {Offer[]} batch - Due jobs
 * @param {Wake} wake - Store one message */
async function offerJobs(deps, batch, wake) {
  await deps.tx.run(async () => {
    const offers = [];
    for (const { row, cause } of batch) {
      const previous = fromJson(row.metadata, {});
      const metadata = { ...previous, retryOffered: Number(row.updated_at) };
      const result = await deps.store.run(
        "UPDATE jobs SET metadata=? WHERE id=? AND state='parked' AND updated_at=? AND metadata=?",
        [toJson(metadata), row.id, row.updated_at, toJson(previous)]
      );
      if (result.changes) {
        offers.push(`${row.id} (${cause})`);
      }
    }
    if (offers.length) {
      await wake(offers);
    }
  });
}

/** @param {QueueDeps} deps - Queue
 * @param {Offer[]} batch - Transient failures with a ready runner */
async function retryAlone(deps, batch) {
  for (const { row } of batch) {
    try {
      await retryParked(deps, row.id, { by: 'queue' }, true);
    } catch (error) {
      if (
        !hasErrorCode(error, 'E_CONFLICT') &&
        !hasErrorCode(error, 'E_NOT_FOUND')
      ) {
        throw error;
      }
    }
  }
}

/** @param {QueueDeps} deps - Queue
 * @param {Wake} [wake] - Enqueue a durable wake when a session can decide
 * @returns {Promise<void>} Once this batch has been offered or retried */
export async function considerParked(deps, wake) {
  const { parkedRetryHours } = await deps.settings.get('swarm');
  if (!parkedRetryHours) {
    return;
  }
  const rows = await snapshots(deps);
  const now = deps.clock.now();
  const batch = [];
  for (const row of rows) {
    const { cause, at, offered } = plan(row, parkedRetryHours, now);
    if (
      !cause ||
      !at ||
      at > now ||
      offered ||
      (!wake && !transient.has(cause))
    ) {
      continue;
    }
    const available = await canRetryNow(deps, row);
    if (available) {
      batch.push({ row, cause });
    }
    if (batch.length === DAILY) {
      break;
    }
  }
  if (wake && batch.length) {
    return offerJobs(deps, batch, wake);
  }
  await retryAlone(deps, batch);
}
