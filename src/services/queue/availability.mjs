import { inRotation } from '../account-selection.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { QueueDeps, LeaseRequest } from '../types.d.ts' */

/** @typedef {{reported?:boolean,nodeId?:string,localAccounts?:boolean,fallbacks:string[],reasons:Map<string,string>}} FallbackPolicy */

/** @param {LeaseRequest} request - Worker offer
 * @returns {Map<string,string>} Providers refusing new jobs on the node
 */
export const offeredReasons = request => {
  const reasons = new Map(
    (request.signedOut ?? []).map(id => [id, 'is signed out'])
  );
  for (const [id, reason] of Object.entries(request.unavailable ?? {})) {
    reasons.set(id, reason);
  }
  for (const [id, limit] of Object.entries(request.providerLimits ?? {})) {
    if (limit === 0 && !reasons.has(id)) {
      reasons.set(id, 'is unavailable');
    }
  }
  return reasons;
};

/**
 * Reuse the account picker’s eligibility checks without marking an account used.
 * @param {QueueDeps} deps - Queue services
 * @param {LeaseRequest} request - Node login status
 * @returns {Promise<FallbackPolicy|null>} Order and public explanations
 */
export const fallbackPolicy = async (deps, request) => {
  const { fallbacks } = await deps.settings.get('swarm');
  const reasons = offeredReasons(request);
  if (!fallbacks.length && !request.unavailable && !reasons.size) {
    const providers = await deps.settings.get('providers');
    if (
      !Object.values(providers).some(config => config.preferredModels.length)
    ) {
      return null;
    }
  }
  if (!request.unavailable && !request.noFileProjects) {
    await accountReasons(deps.accounts, reasons);
  }
  return {
    nodeId: request.nodeId,
    localAccounts: !request.noFileProjects,
    fallbacks,
    reasons,
    reported: Boolean(request.unavailable),
  };
};

/** What stops a provider's pinned jobs too. */
export const PROVIDER_DOWN = /^is (?:disabled|unavailable|signed out)$/;

/**
 * Check the executing node's accounts without reserving one.
 * @param {QueueDeps['accounts']} service - Node account picker
 * @param {Map<string,string>} reasons - Excluded providers
 */
export const accountReasons = async (service, reasons) => {
  const accounts = await service.list();
  for (const provider of new Set(accounts.map(a => a.provider))) {
    if (reasons.has(provider)) {
      continue;
    }
    const { reason, until } = await service.resolve(provider);
    if (!reason) {
      continue;
    }
    if (until === undefined) {
      // An account kept for pinned runs can still work, so this must not read
      // as a signed-out CLI. Primaries refuse a reason they do not know.
      const kept = accounts.some(
        a => a.provider === provider && a.enabled && !inRotation(a)
      );
      reasons.set(provider, kept ? 'has no enabled accounts' : 'is signed out');
      continue;
    }
    const weekly = accounts.some(
      a =>
        a.enabled &&
        a.provider === provider &&
        /weekly/i.test(a.lastError ?? '')
    );
    reasons.set(
      provider,
      weekly
        ? 'hit its weekly limit'
        : 'has no account outside cooldown or usage limits'
    );
  }
};

/**
 * Automatic availability can hide a signed-out pin. A pin with a reset
 * time can still take the retry once its cooldown ends.
 * @param {QueueDeps} deps - Local account picker
 * @param {Row} row - Pinned job
 * @param {Row} metadata - Scheduling policy
 * @param {Pick<FallbackPolicy,'reasons'|'localAccounts'>} offer - Provider exclusions that apply to the pin and whether to check it locally
 * @returns {Promise<boolean>} The pin has no usable account or scheduled reset
 */
export async function unavailablePin(deps, row, metadata, offer) {
  if (offer.reasons.has(row.provider)) {
    return true;
  }
  if (!offer.localAccounts) {
    return false;
  }
  const { reason, until } = await deps.accounts.resolve(row.provider, {
    pinned: row.account_id,
    accountFailover: metadata.accountFailover === true,
  });
  return Boolean(reason && until === undefined);
}

/**
 * A limit on Automatic accounts says nothing about a pin, which is checked on
 * its own before the claim.
 * @param {Row} row - Queued job
 * @param {{reasons:Map<string,string>,skip:string[]}} options - Node's availability and capacity
 * @returns {Map<string, string>} The exclusions that apply to this job.
 */
export const reasonsFor = (row, { reasons, skip }) => {
  const relevant = row.account_id
    ? new Map([...reasons].filter(([, reason]) => PROVIDER_DOWN.test(reason)))
    : reasons;
  return skip.includes(row.provider)
    ? new Map([...relevant, [row.provider, 'is unavailable']])
    : relevant;
};
