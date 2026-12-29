import { satelliteReadiness } from '#cluster/lease-terms.mjs';
import { getProvider } from '#providers/registry.mjs';

import { schedulingMetadata } from './metadata.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { LeaseRequest, QueueDeps } from '../types.d.ts' */

export const NO_PIN = 'no node has a usable account for this pin';

/**
 * Check the account the worker would actually select for this target.
 * @param {QueueDeps} deps - Local account picker
 * @param {Pick<LeaseRequest,'satelliteReady'|'noFileProjects'|'pendingTerms'>} offer - Remote readiness, if advertised
 * @param {Row} row - Effective job target
 * @param {{held?:Set<string>,record?:boolean}} [options] - Reported terms holds and whether to open a local decision
 * @returns {Promise<string|null>} Why the target is held
 */
export const targetHold = async (
  deps,
  offer,
  row,
  { held, record = false } = {}
) => {
  const { provider, account_id: pinned = null } = row;
  const accountFailover = schedulingMetadata(row).accountFailover === true;
  /** @returns {string} A terms acknowledgement is needed. */
  const terms = () =>
    `${getProvider(provider).label} account terms need review on its node`;
  if (offer.noFileProjects || offer.satelliteReady) {
    const reported = satelliteReadiness(offer.pendingTerms);
    const check = offer.satelliteReady ?? reported.satelliteReady;
    const ready = check ? check(provider, pinned, accountFailover) : !pinned;
    if (ready) {
      return null;
    }
    return (held ?? reported.held).size ? terms() : NO_PIN;
  }
  const selected = await deps.accounts.resolve(provider, {
    pinned,
    accountFailover,
  });
  if (selected.reason) {
    return selected.reason;
  }
  const ready = await deps.accounts.ready(
    provider,
    selected.account?.id ?? null,
    record
  );
  return ready ? null : terms();
};

/** @param {QueueDeps} deps - Local account picker
 * @param {Pick<LeaseRequest,'satelliteReady'|'noFileProjects'|'pendingTerms'>} offer - Worker offer
 * @param {Row} row - Effective job target
 * @param {boolean} [record] - Open a terms decision when needed
 * @returns {Promise<boolean>} Whether this target is ready
 */
export const targetReady = async (deps, offer, row, record) => {
  const reason = await targetHold(deps, offer, row, { record });
  return reason === null;
};
