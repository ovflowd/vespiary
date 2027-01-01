import { GPU_LABEL } from '#config/constants.mjs';
import { conflict, forbidden } from '#core/errors.mjs';
import { orchestratorOfScope } from '#orchestrator/instances.mjs';
import { fromJson, toJson } from '#store/columns.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Actor } from '../types.d.ts' */

/**
 * Only queue operations may supply scheduling history.
 * @param {Row} input - Client metadata
 * @returns {Record<string, any>} The cleaned copy
 */
export const initialMetadata = input => {
  const metadata = { ...input };
  delete metadata.unfinished;
  delete metadata.acp;
  delete metadata.accountFailover;
  delete metadata.usedAccountId;
  delete metadata.usedAccountLabel;
  delete metadata.checkRuns;
  delete metadata.gateFailureSummary;
  delete metadata.providerCooldowns;
  delete metadata.attemptedTargets;
  delete metadata.refusalTargets;
  delete metadata.mergeRuns;
  delete metadata.usageLimitUntil;
  delete metadata.baseRequeues;
  delete metadata.keptOnNode;
  delete metadata.keptForCommit;
  delete metadata.lostOn;
  delete metadata.cancelled;
  delete metadata.nodeChosen;
  delete metadata.retries;
  delete metadata.usageLimitRequeues;
  delete metadata.fallback;
  delete metadata.model;
  delete metadata.verdict;
  delete metadata.classifiedReview;
  delete metadata.reviewedSha;
  delete metadata.blockers;
  delete metadata.minors;
  delete metadata.reviewBlocked;
  delete metadata.runnerHold;
  delete metadata.parkReason;
  delete metadata.pullRequest;
  delete metadata.finalCommits;
  delete metadata.tokenId;
  delete metadata.askedFor;
  delete metadata.byOrchestrator;
  delete metadata.requeuedBy;
  delete metadata.gateChecks;
  delete metadata.checksLeftOut;
  delete metadata.checkedOutBase;
  delete metadata.agentTries;
  delete metadata.parkedRetries;
  delete metadata.retryOffered;
  delete metadata.retryingParked;
  delete metadata.parkedUsageLimit;
  delete metadata.agentHold;
  delete metadata.startAfter;
  return metadata;
};

/**
 * What a job that starts or ends keeps. The adapter's version stays when a
 * later attempt runs the CLI, as outside code did see the login.
 *
 * @param {Row} row - The job
 * @param {{ usedAccountId?: string | null, usedAccountLabel?: string | null,
 * acp?: { version?: string, fallback?: string } }} info - What its node says
 * @returns {string | null} The column's new text, or the old one with nothing
 * to add
 */
export const runningMetadata = (row, info) => {
  const { usedAccountId, usedAccountLabel, acp } = info;
  if (usedAccountId === undefined && !acp) {
    return /** @type {string | null} */ (row.metadata);
  }
  const stored = fromJson(row.metadata, {});

  return toJson({
    ...stored,
    ...(usedAccountId !== undefined && {
      usedAccountId,
      usedAccountLabel: usedAccountId ? usedAccountLabel : undefined,
    }),
    ...(acp && { acp: { ...stored.acp, fallback: undefined, ...acp } }),
  });
};

/** Whoever puts a job back in the queue asked for it too, so no token of
 * theirs may approve landing it.
 * @param {Record<string, any>} metadata - The job's
 * @param {Actor} actor - Who queues it again
 * @returns {string[]} Everyone who has */
export const requeuers = ({ requeuedBy = [] }, { by, personId }) => [
  ...new Set([...requeuedBy, personId ? `person:${personId}` : by]),
];

/**
 * Older jobs may contain arbitrary client JSON. Preserve valid entries even
 * alongside malformed ones. Only a target can be permanently rejected.
 * @param {unknown} value - Stored history
 * @param {boolean} targets - Allow the rejection sentinel
 * @returns {Record<string, any>} The valid entries
 */
const history = (value, targets) =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(
        Object.entries(value).filter(
          ([, until]) => Number.isFinite(until) || (targets && until === null)
        )
      )
    : {};

/**
 * @param {Row} row - Job from SQLite or PostgreSQL
 * @returns {Row} Metadata with validated scheduling fields
 */
export const schedulingMetadata = row => {
  const raw = fromJson(row.metadata, {});
  const metadata =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
  if (Object.hasOwn(metadata, 'providerCooldowns')) {
    metadata.providerCooldowns = history(metadata.providerCooldowns, false);
  }
  if (Object.hasOwn(metadata, 'attemptedTargets')) {
    metadata.attemptedTargets = history(metadata.attemptedTargets, true);
  }
  if (!Number.isFinite(metadata.usageLimitUntil)) {
    delete metadata.usageLimitUntil;
  }
  if (
    !Number.isSafeInteger(metadata.baseRequeues) ||
    metadata.baseRequeues < 0
  ) {
    delete metadata.baseRequeues;
  }
  if (!Array.isArray(metadata.lostOn)) {
    delete metadata.lostOn;
  }
  const count = metadata.usageLimitRequeues;
  if (!Number.isSafeInteger(count) || count < 0) {
    delete metadata.usageLimitRequeues;
  }
  return metadata;
};

/**
 * The labels a job needs: its own, its project's, and the GPU label when it
 * asked for the GPU.
 *
 * @param {{ labels: string[], gpu?: boolean }} data - The job's input
 * @param {string[]} projectLabels - Its project's labels
 * @returns {string[]} The labels, each once
 */
export const jobLabels = ({ labels, gpu }, projectLabels) => {
  const required = new Set([...labels, ...projectLabels]);
  if (gpu) {
    required.add(GPU_LABEL);
  }
  return [...required];
};

/**
 * Tells whether a job must stay on its provider.
 *
 * @param {Row} row - Job
 * @param {Row} metadata - Persisted routing restrictions
 * @returns {boolean} Whether the provider is pinned
 */
export const providerPinned = (row, metadata) =>
  Boolean(row.account_id) || metadata.providerLocked === true;

/** A person signs in as one, through the dashboard, a token, a chat or the
 * CLI. Vespiary, agents and orchestrators do not.
 * @param {{by:string,principal?:string}} actor - Who asks
 * @returns {boolean} Whether a person is behind it */
export const byPerson = ({ by, principal }) =>
  /^(?:person|passkey|token|chat):|^cli$/.test(by) &&
  !orchestratorOfScope(principal);

/**
 * Checks an account or provider edit and drops the pin that a switch leaves behind.
 *
 * @param {Row} row - Job
 * @param {Row} metadata - Persisted routing restrictions
 * @param {{provider?:string,accountId?:string|null, accountFailover?:boolean}} patch - Explicit edits
 * @param {{mayChangeAccount?:boolean}} actor - Caller permissions
 * @returns {{ provider?: string, accountId?: string | null, accountFailover?:
 * boolean }} The edit to apply
 */
export const accountEdit = (row, metadata, patch, actor) => {
  const switching =
    patch.provider !== undefined && patch.provider !== row.provider;
  if (
    !actor.mayChangeAccount &&
    (patch.accountId !== undefined ||
      patch.accountFailover !== undefined ||
      (switching && (row.account_id || metadata.accountFailover === true)))
  ) {
    throw forbidden('Only an owner can change accounts');
  }
  if (!switching) {
    return patch;
  }
  if (metadata.providerLocked === true) {
    throw conflict('Worker job is pinned to its provider');
  }
  // A client may echo the old pin along with the new provider.
  return patch.accountId && patch.accountId !== row.account_id
    ? patch
    : { accountId: null };
};

/**
 * A provider cooldown belongs to the old target.
 * @param {Row} row - Current schedule
 * @param {Row} metadata - Mutable routing history
 * @param {string} provider - Requested provider
 * @returns {Row[string]} When the job may run
 */
export function resetProviderWait(row, metadata, provider) {
  let available = row.available_at;
  if (row.provider !== provider) {
    if (metadata.usageLimitUntil === Number(available)) {
      available = null;
    }
    delete metadata.usageLimitUntil;
    delete metadata.usageLimitRequeues;
  }
  return available;
}

/** Only an attempt that ran can supply the source of a local snapshot. Until
 * then the earlier source and a request to start fresh stay.
 * @param {Row} row - Previous attempt
 * @param {number} available - When the next attempt can start
 * @param {boolean} [fresh] - Discard previous edits on request
 * @param {string} [reason] - Automatic retry cause
 * @returns {Row} A short-lived preference, never a hard pin */
export function unfinishedWork(row, available, fresh = false, reason) {
  if (
    row.mode !== 'rw' ||
    row.kind !== 'agent' ||
    row.created_by === 'merge-queue' ||
    row.state === 'succeeded'
  ) {
    return {};
  }
  const until = available + 30_000;
  const { unfinished } = schedulingMetadata(row);
  if (!row.lease_node || !row.started_at) {
    return unfinished
      ? {
          unfinished: {
            ...unfinished,
            until,
            fresh: fresh || unfinished.fresh,
          },
        }
      : {};
  }
  let stopped = 'attempt failed';
  if (row.state === 'cancelled') {
    stopped = 'cancelled';
  } else if (/timed out|time limit/i.test(row.error)) {
    stopped = 'time limit';
  } else if (row.failure_kind === 'connection') {
    stopped = 'connection lost';
  }
  return {
    unfinished: {
      id: row.id,
      node: row.lease_node,
      until,
      reason: reason ?? stopped,
      fresh,
    },
  };
}
