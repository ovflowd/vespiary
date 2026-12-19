import { conflict } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';
import {
  validReset,
  cooldownUntil,
  AUTH_FAILURE,
  MODEL_REJECTION,
} from '#providers/limits.mjs';

import { ACTIVE_STATES_SQL, JOB_ERROR_MAX } from '../constants.mjs';
import { toJson } from '../utils.mjs';
import { rejectModel } from './fallbacks.mjs';
import { schedulingMetadata } from './metadata.mjs';
import { jobSubject } from './rows.mjs';

/** @import { Row, SqlValue } from '#store/types.d.ts' */
/** @import { FailureOutcome, JobFailure, QueueDeps } from '../types.d.ts' */

/**
 * @typedef {object} Failure
 * @property {string} error - What went wrong
 * @property {boolean} [modelRejected] - Confirmed by the agent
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
 * is requeued within a separate bound.
 *
 * @param {Row} row - The job's row
 * @param {Failure} failure - What went wrong
 * @param {number} attempts - The attempts made, this one included
 * @returns {FailureOutcome} The outcome
 */
const failureOutcome = (row, { retryable, usageLimited }, attempts) => {
  if (usageLimited) {
    return 'requeued';
  }

  if (!retryable) {
    return 'failed';
  }

  return attempts >= Number(row.max_attempts) ? 'parked' : 'requeued';
};

/**
 * The update and event for a failure's outcome.
 *
 * @param {QueueDeps} deps - The clock and backoff
 * @param {Row} row - The job's row
 * @param
 * {{ park?:string, outcome: FailureOutcome, common: SqlValue[], modelRejected:boolean, attempts: number, usageLimited?: JobFailure['usageLimited'] }}
 * failure - The outcome, the leading parameters every outcome sets
 * (attempts, error, exit code), the attempt count and the usage limit, if any
 * @returns {FailureChange} The change
 */
const failureChange = ({ clock, backoffMs }, row, failure) => {
  const { outcome, common, attempts, usageLimited } = failure;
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
    const reason = failure.park ? 'provider' : 'attempts';
    const metadata = { ...schedulingMetadata(row), parkReason: reason };

    return {
      set: `state = 'parked', attempts = ?, error = ?, exit_code = ?, finished_at = ?, updated_at = ?,
        lease_token = NULL, lease_expires_at = NULL, metadata = ?`,
      params: [...common, now, now, toJson(metadata)],
      event: 'job.parked',
      extra: { reason },
    };
  }

  const availableAt =
    usageLimited?.availableAt ??
    (failure.modelRejected ? now : now + backoffMs(attempts));
  let reason = failure.modelRejected ? 'model_rejected' : 'retry';
  const metadata = schedulingMetadata(row);
  delete metadata.usageLimitUntil;
  if (usageLimited) {
    reason = 'usage_limit';
    if (availableAt > now) {
      metadata.providerCooldowns = {
        ...metadata.providerCooldowns,
        [row.provider]: availableAt,
      };
      metadata.attemptedTargets = {
        ...metadata.attemptedTargets,
        [JSON.stringify([row.provider, row.model])]: availableAt,
      };
      metadata.usageLimitUntil = availableAt;
    }
    metadata.usageLimitRequeues = (metadata.usageLimitRequeues ?? 0) + 1;
  }

  return {
    set: `state = 'queued', attempts = ?, error = ?, exit_code = ?, available_at = ?, updated_at = ?,
      lease_node = NULL, lease_token = NULL, lease_expires_at = NULL, pid = NULL, started_at = NULL, metadata = ?`,
    params: [...common, availableAt, now, toJson(metadata)],
    event: 'job.requeued',
    extra: {
      reason,
      availableAt,
    },
  };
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
  const { usageLimited, park } = await retryPolicy(deps, row, failure);
  const attempts = Number(row.attempts) + (usageLimited ? 0 : 1);
  const error = scrubText(
    park ? `${park} ${failure.error}` : failure.error,
    JOB_ERROR_MAX,
    failure.guardToken
  );
  const modelRejected =
    !usageLimited &&
    failure.retryable &&
    (failure.modelRejected ?? MODEL_REJECTION.test(failure.error));
  let outcome = failureOutcome(row, { ...failure, usageLimited }, attempts);
  if (park) {
    outcome = 'parked';
  }
  if (modelRejected && outcome === 'requeued') {
    const next = await rejectModel(deps, row);
    if (!next) {
      outcome = 'failed';
    }
  }
  const change = failureChange(deps, row, {
    outcome,
    park,
    modelRejected,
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

  await deps.tx.append(change.event, jobSubject(row), {
    jobId: row.id,
    projectId: row.project_id,
    title: row.title,
    nodeId: row.lease_node,
    attempts,
    error,
    ...change.extra,
  });

  return outcome;
};

/**
 * @param {QueueDeps} deps - Services
 * @param {Row} row - Current attempt
 * @param {Failure} failure - Provider diagnostic
 */
const retryPolicy = async (deps, row, failure) => {
  const auth = AUTH_FAILURE.test(failure.error);
  let usageLimited = auth ? undefined : failure.usageLimited;
  const count = schedulingMetadata(row).usageLimitRequeues ?? 0;
  let park = auth
    ? 'Authentication failed. Sign in again or change accounts before retrying.'
    : '';
  if (usageLimited) {
    const swarm = await deps.settings.get('swarm');
    if (count >= swarm.maxProviderRequeues) {
      park =
        'Provider retry limit reached. Check provider capacity before retrying.';
    }
    const now = deps.clock.now();
    const reset = validReset(usageLimited.availableAt, now);
    const delay = Math.min(3600000, 1000 * 2 ** Math.min(count, 12));
    let availableAt = now + delay;
    if (reset === null) {
      availableAt = cooldownUntil({ text: '', resetsAt: null }, now);
    } else if (reset > now) {
      availableAt = Math.max(now + 1000, reset);
    }
    usageLimited = { availableAt };
  }
  return { usageLimited, park };
};
