import { fromJson } from '#store/columns.mjs';
import { GATE_FAILURE_PREFIX } from '#web/lib/gate-failure.mjs';

import { MAX_CONNECTION_REQUEUES } from '../constants.mjs';

/** @import {Row} from '#store/types.d.ts' */
/** @import {Job} from '../types.d.ts' */

const needsPerson =
  /approv|decision|question|permission|unauthori|forbidden|denied|\brefus|credential|\bauth\b|authentic|login|log in|private key|failed to sign|certificate|sign[ -]?(?:in|out|ed|ing|ature)|token|password|passphrase|api[ _-]?key|security|sandbox|policy|untrusted|outsider|outside (?:text|input)|external (?:text|input)|signer|unsigned|keychain|publickey|passkey|authorization|human|awaiting input|needs input|user input|must sign|manual|owner|gpg|ssh key|401|403/i;
const network =
  /\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|ECONNREFUSED|network (?:error|failure|timeout|unreachable)|connection (?:reset|timed out)|could not resolve host|socket hang up)\b/i;

/** @param {Row} row - Parked snapshot
 * @returns {string|undefined} Stable cause, independent of node names, times and command output */
export function retryCause(row) {
  const meta = fromJson(row.metadata, {});
  const error = String(row.error ?? '');
  if (
    row.state !== 'parked' ||
    !['attempts', 'target'].includes(meta.parkReason) ||
    meta.runnerHold ||
    meta.refusalRetryOf ||
    row.created_by === 'merge-queue' ||
    row.followup_wait_for ||
    ['sandbox', 'refused', 'git-credentials'].includes(row.failure_kind) ||
    needsPerson.test(error) ||
    needsPerson.test(meta.gateFailureSummary ?? '')
  ) {
    return;
  }
  return diagnostic(row, meta, error);
}

/** @param {Row} row - Parked job
 * @param {Row} meta - Scheduling metadata
 * @param {string} error - Last failure
 * @returns {string|undefined} Cause known to resolve without a change */
function diagnostic(row, meta, error) {
  if (
    /^(?:blocked: stale base|(?:blocked: )?(?:the )?(?:target|base)(?: branch)? (?:has )?moved)\b/i.test(
      error
    ) &&
    !/unfinished|cannot|conflict/i.test(error)
  ) {
    return 'target moved';
  }
  if (meta.parkReason !== 'attempts') {
    return;
  }
  if (error.startsWith(GATE_FAILURE_PREFIX) || /^check failed/i.test(error)) {
    const evidence = `${error} ${meta.gateFailureSummary ?? ''}`;
    return network.test(evidence) ||
      /unrelated|outside (?:the|this) change|infrastructure|pre-existing|flaky/i.test(
        evidence
      )
      ? 'external check failure'
      : undefined;
  }
  return outage(row, error);
}

/** @param {Row} row - Job
 * @param {string} error - Last failure
 * @returns {string|undefined} Recognized outage */
function outage(row, error) {
  if (
    row.failure_kind === 'connection' ||
    /lost its connection|(?:runner|node) (?:offline|unavailable|disconnected)/i.test(
      error
    )
  ) {
    return 'lost connection to a runner';
  }
  if (
    fromJson(row.metadata, {}).parkedUsageLimit ||
    /usage limit|rate limit|quota exceeded|HTTP 429/i.test(error)
  ) {
    return 'provider limit';
  }
  if (
    /provider (?:unavailable|overloaded)|service unavailable|bad gateway|gateway timeout|HTTP 50[234]/i.test(
      error
    )
  ) {
    return 'provider outage';
  }
  if (network.test(error)) {
    return 'network failure';
  }
  if (
    ['disk', 'pressure', 'process'].includes(row.failure_kind) ||
    /infrastructure (?:failure|error)/i.test(error)
  ) {
    return 'infrastructure failure';
  }
}

/** The review loop must not replace a job waiting for a delayed retry.
 * @param {Job} job - Fix or review
 * @returns {boolean} Whether this park belongs to the queue */
export function waitingForRetry(job) {
  if (job.state !== 'parked') {
    return false;
  }
  if (job.metadata.retryingParked) {
    return true;
  }
  if (job.metadata.lostOn?.length >= MAX_CONNECTION_REQUEUES) {
    return false;
  }
  return Boolean(
    retryCause({
      state: job.state,
      metadata: job.metadata,
      error: job.error,
      failure_kind: job.failureKind,
    })
  );
}
