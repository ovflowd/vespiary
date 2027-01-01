import { conflict } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';
import { CREDENTIAL_RETRY_MS } from '#git/credential-wait.mjs';
import { boundReset, MODEL_REJECTION } from '#providers/limits.mjs';
import { fromJson, toJson } from '#store/columns.mjs';
import { GATE_FAILURE_PREFIX } from '#web/lib/gate-failure.mjs';

import {
  ACTIVE_STATES_SQL,
  JOB_ERROR_MAX,
  MAX_BASE_REQUEUES,
  MAX_CONNECTION_REQUEUES,
  MAX_DISK_REQUEUES,
  MAX_USAGE_LIMIT_REQUEUES,
} from '../constants.mjs';
import { closeObsolete } from '../request-maintenance.mjs';
import { rejectModel, targetKey } from './fallbacks.mjs';
import { schedulingMetadata, unfinishedWork } from './metadata.mjs';
import { reviewStopped } from './review-stop.mjs';
import { jobSubject, revokeJobTokens } from './rows.mjs';

/** @import {CheckRun} from '#executor/check-report.mjs' */
/** @import { Row, SqlValue } from '#store/types.d.ts' */
/** @import { FailureOutcome, JobFailure, QueueDeps } from '../types.d.ts' */

/**
 * @typedef {object} Failure
 * @property {string} error - What went wrong
 * @property {CheckRun[]} [checkRuns] - Command measurements
 * @property {string} [gateFailureSummary] - Plain-text summary of the check output
 * @property {boolean} [baseMoved] - The agent has to work on a newer target.
 * Older satellites send it whenever the target moved
 * @property {boolean} [modelRejected] - Confirmed by the agent
 * @property {boolean} [credentialWait] - Git could not supply a credential
 * @property {boolean} [connectionLost] - Its node went away or restarted
 * @property {boolean} [memoryRetry] - A free retry after OOM
 * @property {boolean} [memoryFailure] - A confirmed OOM
 * @property {boolean} [diskFull] - Its node's disk was full
 * @property {boolean} retryable - Whether another attempt may succeed
 * @property {number | null} [exitCode] - The agent's exit code
 * @property {JobFailure['usageLimited']} [usageLimited] - Its account hit a
 * usage limit: requeued without using up an attempt
 * @property {string | null} guardToken - The lease token the update must
 * still match, or null to skip the check
 */

/**
 * @typedef {object} FailureChange
 * @property {string} set - The SET clause
 * @property {SqlValue[]} params - Its parameters
 * @property {string} event - The event to publish
 * @property {Record<string, unknown>} extra - Event data beyond the common
 * fields
 */

/**
 * What a failure does to a job: fail it for good, park it once its attempts
 * are used up, or requeue it. A usage limit says nothing about the job, so it
 * is always requeued.
 *
 * @param {Row} row - The job's row
 * @param {Failure} failure - What went wrong
 * @param {number} attempts - The attempts made, this one included
 * @param {boolean} stopped - Whether the owner stopped the review series
 * @returns {FailureOutcome} The outcome
 */
const failureOutcome = (
  row,
  { retryable, usageLimited, memoryRetry, credentialWait },
  attempts,
  stopped
) => {
  const metadata = schedulingMetadata(row);
  if (credentialWait && retryable && !stopped && !metadata.retryingParked) {
    return 'requeued';
  }
  if (row.created_by === 'merge-queue' && metadata.hunkOnly) {
    return 'failed';
  }
  if (!usageLimited && !retryable && !memoryRetry) {
    return 'failed';
  }

  return stopped ||
    metadata.retryingParked ||
    (!usageLimited && !memoryRetry && attempts >= Number(row.max_attempts))
    ? 'parked'
    : 'requeued';
};

/**
 * Classify why a job went back to the queue.
 * @param {{usageLimited?: JobFailure['usageLimited'],modelRejected:boolean,connectionLosses:number,memoryRetry?:boolean,diskRetry?:boolean}} reason - Failure flags
 * @returns {'memory' | 'connection' | 'disk' | 'usage_limit' | 'model_rejected' |
 * 'retry'} The most specific cause.
 */
const requeueReason = reason => {
  if (reason.usageLimited) {
    return 'usage_limit';
  }
  if (reason.modelRejected) {
    return 'model_rejected';
  }
  if (reason.connectionLosses) {
    return 'connection';
  }
  if (reason.diskRetry) {
    return 'disk';
  }
  return reason.memoryRetry ? 'memory' : 'retry';
};

/**
 * The update and event for a failure's outcome.
 *
 * @param {QueueDeps} deps - The clock and backoff
 * @param {Row} row - The job's row
 * @param
 * {{ outcome: FailureOutcome, common: SqlValue[], credentialWait?:boolean, baseRetry:boolean, connectionLosses:number, diskRetry:boolean, modelRejected:boolean, parkedUsageLimit?:boolean, parkReason:string, memoryRetry?:boolean, attempts: number, usageLimited?: JobFailure['usageLimited'] }}
 * failure - The outcome, the leading parameters every outcome sets
 * (attempts, error, exit code), the attempt count and the usage limit, if any
 * @returns {FailureChange} The change
 */
const failureChange = ({ clock, backoffMs }, row, failure) => {
  const { outcome, common, attempts, connectionLosses, usageLimited } = failure;
  const now = clock.now();

  if (outcome === 'failed') {
    return {
      set: `state = 'failed', attempts = ?, error = ?, exit_code = ?, finished_at = ?, updated_at = ?,
        lease_token = NULL, lease_expires_at = NULL`,
      params: [...common, now, now],
      event: 'job.failed',
      extra: {},
    };
  }

  if (outcome === 'parked') {
    const metadata = {
      ...schedulingMetadata(row),
      parkReason: failure.parkReason,
      ...(failure.parkedUsageLimit && { parkedUsageLimit: true }),
    };

    return {
      set: `state = 'parked', attempts = ?, error = ?, exit_code = ?, finished_at = ?, updated_at = ?,
        lease_token = NULL, lease_expires_at = NULL, metadata = ?`,
      params: [...common, now, now, toJson(metadata)],
      event: 'job.parked',
      extra: { reason: metadata.parkReason },
    };
  }

  const availableAt = failure.credentialWait
    ? now + CREDENTIAL_RETRY_MS
    : (boundReset(usageLimited?.availableAt ?? null, now) ??
      (failure.baseRetry || failure.modelRejected || failure.memoryRetry
        ? now
        : now +
          backoffMs(attempts + connectionLosses + Number(failure.diskRetry))));
  const metadata = retryMetadata(row, failure.baseRetry, usageLimited, {
    availableAt,
    now,
    connectionLosses,
    diskRetry: failure.diskRetry,
  });

  return {
    set: `state = 'queued', node_affinity = CASE WHEN ? = 1 THEN lease_node ELSE node_affinity END, attempts = ?, error = ?, exit_code = ?, available_at = ?, updated_at = ?,
      lease_node = NULL, lease_token = NULL, lease_expires_at = NULL, pid = NULL, started_at = NULL, metadata = ?`,
    params: [
      Number(failure.baseRetry),
      ...(failure.baseRetry ? [common[0], null, null] : common),
      availableAt,
      now,
      toJson(metadata),
    ],
    event: 'job.requeued',
    extra: {
      reason: failure.baseRetry ? 'base_moved' : requeueReason(failure),
      availableAt,
    },
  };
};

/**
 * Record retry budgets separately from ordinary failed attempts.
 * @param {Row} row - Current job
 * @param {boolean} baseRetry - Rechecking retained work
 * @param {JobFailure['usageLimited']} usageLimited - Provider cooldown
 * @param {{availableAt:number,now:number,connectionLosses:number,diskRetry:boolean}} retry - Next lease, current time, free retries after a lost connection and whether a full disk gives this one
 * @returns {Row} The metadata to store with the requeued job.
 */
function retryMetadata(
  row,
  baseRetry,
  usageLimited,
  { availableAt, now, connectionLosses, diskRetry }
) {
  const metadata = schedulingMetadata(row);
  delete metadata.usageLimitUntil;
  if (baseRetry) {
    delete metadata.unfinished;
    metadata.baseRequeues = (metadata.baseRequeues ?? 0) + 1;
    // Later jobs of this work must not take the node for a wish of a person.
    metadata.keptOnNode ??= row.node_affinity === null;
  }
  if (connectionLosses) {
    metadata.lostOn = [...(metadata.lostOn ?? []), row.lease_node];
  }
  if (diskRetry) {
    metadata.diskRequeues = (metadata.diskRequeues ?? 0) + 1;
  }
  if (usageLimited) {
    if (availableAt > now) {
      metadata.providerCooldowns = {
        ...metadata.providerCooldowns,
        [row.provider]: availableAt,
      };
      metadata.attemptedTargets = {
        ...metadata.attemptedTargets,
        [targetKey(row.provider, row.model)]: availableAt,
      };
      metadata.usageLimitUntil = availableAt;
    }
    metadata.usageLimitRequeues = (metadata.usageLimitRequeues ?? 0) + 1;
  }

  if (!baseRetry) {
    const cause = usageLimited ? 'usage limit' : 'attempt failed';
    Object.assign(
      metadata,
      unfinishedWork(
        row,
        availableAt,
        false,
        connectionLosses ? 'connection lost' : cause
      )
    );
  }
  return metadata;
}

/**
 * Park only the snapshot we evaluated, leaving concurrent edits alone.
 * @param {QueueDeps} deps - Queue services
 * @param {Row} row - Queued snapshot
 * @param {string} message - Routing problem
 * @returns {Promise<number>} Rows parked; zero when the job changed meanwhile.
 */
export const parkTarget = async (deps, row, message) => {
  const { store, tx, clock } = deps;
  const error = scrubText(message, JOB_ERROR_MAX);
  const metadata = { ...schedulingMetadata(row), parkReason: 'target' };
  const result = await store.run(
    "UPDATE jobs SET state = 'parked', error = ?, metadata = ?, updated_at = ? WHERE id = ? AND state = 'queued' AND updated_at = ? AND provider = ?",
    [error, toJson(metadata), clock.now(), row.id, row.updated_at, row.provider]
  );
  if (result.changes) {
    await closeObsolete(deps, row.id);
    await tx.append('job.parked', jobSubject(row), {
      jobId: row.id,
      projectId: row.project_id,
      title: row.title,
      reason: 'target',
      error,
    });
  }
  return result.changes;
};

/**
 * @param {Failure} failure - Runner outcome
 * @param {JobFailure['usageLimited']} usageLimited - Active quota wait
 * @returns {boolean} Whether the model itself must not be tried again.
 */
const rejectedModel = (failure, usageLimited) =>
  !usageLimited &&
  failure.retryable &&
  (failure.modelRejected ?? MODEL_REJECTION.test(failure.error));

/**
 * Memory recovery and provider cooldown retries do not spend a normal attempt.
 * @param {Failure} failure - Failed execution
 * @param {JobFailure['usageLimited']} usageLimited - Remaining cooldown retry
 * @returns {boolean} Whether this failure counts against the attempts.
 */
const spendsAttempt = (failure, usageLimited) =>
  !usageLimited && !failure.memoryRetry && !failure.credentialWait;

/**
 * Count the lost connections of a job that gets a free retry for this one. The
 * merge queue tries its own jobs again by itself.
 * @param {Row} row - Current job
 * @param {Failure} failure - Runner outcome
 * @returns {number} All of them, or 0 when this one is no reason for a retry
 */
const freeLosses = (row, { connectionLost, retryable }) => {
  const losses = (schedulingMetadata(row).lostOn?.length ?? 0) + 1;
  return connectionLost &&
    retryable &&
    row.created_by !== 'merge-queue' &&
    losses <= MAX_CONNECTION_REQUEUES
    ? losses
    : 0;
};

/**
 * Bound automatic base refreshes even on a continuously moving branch.
 * @param {Row} row - Current job
 * @param {Failure} failure - Runner outcome
 * @returns {{ attempts: number, baseRetry: boolean, connectionLosses: number,
 * diskRetry: boolean, usageLimited: { availableAt: number } | undefined, retryable: boolean }} The
 * counters and verdict for this failure.
 */
function retryBudget(row, failure) {
  const metadata = schedulingMetadata(row);
  // Only the node holding the retained worktree can recheck these edits.
  const baseRetry = Boolean(failure.baseMoved && failure.retryable);
  const retryable = baseRetry
    ? (metadata.baseRequeues ?? 0) < MAX_BASE_REQUEUES
    : failure.retryable;
  const requeues = metadata.usageLimitRequeues ?? 0;
  const usageLimited =
    requeues < MAX_USAGE_LIMIT_REQUEUES ? failure.usageLimited : undefined;
  const connectionLosses = freeLosses(row, failure);
  const diskRetry =
    Boolean(failure.diskFull && retryable) &&
    (metadata.diskRequeues ?? 0) < MAX_DISK_REQUEUES;
  const free = baseRetry || connectionLosses || diskRetry;
  const attempts =
    Number(row.attempts) +
    Number(!free && spendsAttempt(failure, usageLimited));
  return {
    attempts,
    baseRetry,
    connectionLosses,
    diskRetry,
    usageLimited,
    retryable,
  };
}

/** @param {QueueDeps} deps - Queue storage
 * @param {Row} row - Job before applying the failure
 * @param {Failure} failure - Executor report
 * @param {{error:string,attempts:number,change:FailureChange}} applied - Stored evidence, attempts and event
 */
const publishFailure = async (
  deps,
  row,
  failure,
  { error, attempts, change }
) => {
  const gateFailureSummary =
    error.startsWith(GATE_FAILURE_PREFIX) && failure.gateFailureSummary
      ? scrubText(failure.gateFailureSummary, 1200, failure.guardToken)
      : null;
  if (
    failure.checkRuns ||
    gateFailureSummary ||
    fromJson(row.metadata, {}).gateFailureSummary
  ) {
    const current = await deps.store.get(
      'SELECT metadata FROM jobs WHERE id = ?',
      [row.id]
    );
    const metadata = fromJson(current?.metadata, {});
    metadata.checkRuns = failure.checkRuns;
    if (gateFailureSummary) {
      metadata.gateFailureSummary = gateFailureSummary;
    } else {
      delete metadata.gateFailureSummary;
    }
    await deps.store.run('UPDATE jobs SET metadata = ? WHERE id = ?', [
      toJson(metadata),
      row.id,
    ]);
  }
  await deps.tx.append(change.event, jobSubject(row), {
    jobId: row.id,
    projectId: row.project_id,
    title: row.title,
    nodeId: row.lease_node,
    attempts,
    error,
    ...change.extra,
    ...(gateFailureSummary && { gateFailureSummary }),
    ...(failure.memoryFailure && { failureKind: 'memory' }),
  });
};

/**
 * Shared by `fail` and `reclaimExpired`: back to queued with backoff, or
 * parked once attempts run out, or failed when not retryable.
 *
 * @param {QueueDeps} deps - The store, transactor, clock and backoff
 * @param {Row} row - The job's row
 * @param {Failure} failure - What went wrong
 * @returns {Promise<FailureOutcome>} What happened to the job
 */
export const applyFailure = async (deps, row, failure) => {
  const budget = retryBudget(row, failure);
  const { attempts, baseRetry, connectionLosses, usageLimited } = budget;
  const { retryable, diskRetry } = budget;
  let error = scrubText(failure.error, JOB_ERROR_MAX, failure.guardToken);
  const modelRejected = rejectedModel(failure, usageLimited);
  const stopped = await reviewStopped(deps, row.kind, row.id);
  let outcome = failureOutcome(
    row,
    { ...failure, usageLimited, retryable },
    attempts,
    stopped
  );
  let parkReason = stopped ? 'held' : 'attempts';
  if (modelRejected && outcome === 'requeued') {
    const next = await rejectModel(deps, row);
    if (next && 'park' in next) {
      parkReason = 'target';
      outcome = 'parked';
      error = scrubText(next.park, JOB_ERROR_MAX, failure.guardToken);
    } else if (!next) {
      outcome = 'failed';
    }
  }
  const change = failureChange(deps, row, {
    outcome,
    modelRejected,
    baseRetry,
    connectionLosses,
    diskRetry,
    credentialWait: failure.credentialWait,
    memoryRetry: failure.memoryRetry,
    parkReason,
    parkedUsageLimit: Boolean(failure.usageLimited),
    common: [attempts, error, failure.exitCode ?? null],
    attempts,
    usageLimited,
  });
  const guarded = failure.guardToken !== null;
  const result = await deps.store.run(
    `UPDATE jobs SET ${change.set}
     WHERE id = ? AND state IN ${ACTIVE_STATES_SQL}${guarded ? ' AND lease_token = ?' : ''}`,
    [...change.params, row.id, ...(guarded ? [failure.guardToken] : [])]
  );

  if (result.changes === 0) {
    throw conflict(`job ${row.id} lease lost`);
  }
  await revokeJobTokens(deps, row.id);

  if (outcome !== 'requeued') {
    await closeObsolete(deps, row.id);
  }
  await publishFailure(deps, row, failure, { error, attempts, change });

  return outcome;
};
