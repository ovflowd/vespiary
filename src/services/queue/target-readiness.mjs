import { satelliteReadiness } from '#cluster/lease-terms.mjs';
import { getProvider } from '#providers/registry.mjs';
import { jobRoleQuery, roleProblem } from '#providers/roles.mjs';

import { schedulingMetadata } from './metadata.mjs';

/** @import { Settings } from '#config/types.d.ts' */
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

/**
 * @param {Settings['providers']} providers - Provider settings
 * @param {Row} row - Job restrictions
 * @param {{provider:string,model:string|null}} target - Effective choice
 * @param {boolean} [reported] - The node reported provider availability
 * @returns {boolean} Whether the provider's roles permit the target.
 */
export const roleAllows = (providers, row, { provider, model }, reported) => {
  const settings = providers[/** @type {keyof typeof providers} */ (provider)];
  const effective = reported
    ? { ...providers, [provider]: { ...settings, enabled: true } }
    : providers;
  return !roleProblem(provider, {
    providers: effective,
    model,
    ...jobRoleQuery(row.kind, row.mode),
  });
};

/**
 * A job can rely on other nodes for a model that this one never sets.
 * @param {QueueDeps} deps - Services
 * @param {Row} row - Queued job with the target of this node
 * @returns {Promise<boolean>} Whether only other nodes can supply the model.
 */
export const lacksModel = async (deps, row) => {
  const { provider, model } = row;
  if (model || !row.node_targets) {
    return false;
  }
  const providers = await deps.settings.get('providers');
  return !roleAllows(providers, row, { provider, model }, true);
};
