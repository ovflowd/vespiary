import { GPU_LABEL } from '#config/constants.mjs';
import { conflict, forbidden } from '#core/errors.mjs';

import { fromJson } from '../utils.mjs';

/** @import { Row } from '#store/types.d.ts' */

/**
 * Only queue operations may supply scheduling history.
 * @param {Row} input - Client metadata
 */
export const initialMetadata = input => {
  const metadata = { ...input };
  delete metadata.accountFailover;
  delete metadata.usedAccountId;
  delete metadata.providerCooldowns;
  delete metadata.attemptedTargets;
  delete metadata.usageLimitUntil;
  delete metadata.baseRequeues;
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
  return metadata;
};

/**
 * Older jobs may contain arbitrary client JSON. Preserve valid entries even
 * alongside malformed ones. Only a target can be permanently rejected.
 * @param {unknown} value - Stored history
 * @param {boolean} targets - Allow the rejection sentinel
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

/** @param {Row} row - Job
 * @param {Row} metadata - Persisted routing restrictions */
export const providerPinned = (row, metadata) =>
  Boolean(row.account_id) || metadata.providerLocked === true;

/** @param {Row} row - Job
 * @param {Row} metadata - Persisted routing restrictions
 * @param {{provider:string, patch:{accountId?:string|null, accountFailover?:boolean}}} edit - Requested provider and explicit edits
 * @param {{keepAccount?:boolean}} caller - Whether the pin is out of their reach */
export const accountEdit = (row, metadata, { provider, patch }, caller) => {
  if (row.provider === provider) {
    return patch;
  }
  if (metadata.providerLocked === true) {
    throw conflict('Worker job is pinned to its provider');
  }
  // A client may echo the old pin along with the new provider.
  if (patch.accountId && patch.accountId !== row.account_id) {
    return patch;
  }
  if (caller.keepAccount && row.account_id) {
    throw forbidden('Only an owner can change accounts');
  }
  return { accountId: null };
};

/** A provider cooldown belongs to the old target.
 * @param {Row} row - Current schedule
 * @param {Row} metadata - Mutable routing history
 * @param {string} provider - Requested provider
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
