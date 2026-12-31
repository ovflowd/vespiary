/** @import { Project } from '#services/types.d.ts' */
import { PROVIDER_IDS } from '#config/constants.mjs';

/** @import { LeaseRequest } from './types.d.ts' */

/** Check the terms of the account a run would pick, not of a better ranked one
 * that is signed out or limited.
 * @param {NonNullable<LeaseRequest['accounts']>} accounts - Satellite account picker
 * @param {string} provider - Provider
 * @param {boolean} recordUse - Record an actual attempt
 * @returns {Promise<boolean>}
 * False when there is no usable account or its terms still need acceptance.
 */
const automaticReady = async (accounts, provider, recordUse) => {
  const { account, reason } = await accounts.resolve(provider);
  if (reason) {
    return false;
  }
  return accounts.ready(provider, account?.id ?? null, recordUse);
};

/** Preview automatic and pinned targets without turning polling into use.
 * @param {LeaseRequest} request - Satellite account picker and capacity
 * @param {boolean} [supported] - Primary accepts per-target holds
 * @returns {Promise<{ providerLimits: Record<string, number> | undefined; pendingTerms?: undefined; } | { pendingTerms: string[]; providerLimits: Record<string, number> | undefined; }>}
 * Provider limits and any terms that need acknowledgment before dispatch.
 */
export const termsOffer = async ({ accounts, providerLimits }, supported) => {
  if (!accounts) {
    return { providerLimits };
  }
  const pendingTerms = [];
  for (const provider of PROVIDER_IDS) {
    const ready = await automaticReady(accounts, provider, false);
    if (!ready) {
      pendingTerms.push(provider);
    }
  }
  // Keep the existing wire format. Older primaries ignore ready markers.
  const enabled = await accounts.list({ enabled: true });
  for (const { provider, id } of enabled) {
    if (supported) {
      const { reason } = await accounts.resolve(provider, { pinned: id });
      if (reason) {
        continue;
      }
    }
    const ready = await accounts.ready(provider, id, false);
    const key = `${provider}:${id}`;
    if (!ready) {
      pendingTerms.push(key);
    } else if (supported) {
      pendingTerms.push(`ready:${key}`);
    }
  }
  if (supported) {
    return { pendingTerms, providerLimits };
  }
  // Old primaries only understand whole-provider limits.
  const limits = { ...providerLimits };
  for (const key of pendingTerms) {
    limits[key.split(':')[0]] = 0;
  }
  return { providerLimits: limits };
};

/** Check the effective target after fallback selection. A missing offer
 * preserves the previous protocol for older satellites.
 * @param {string[]} [keys] - Pending targets and confirmed ready pins
 * @returns {{ satelliteReady: ((provider: string, pinned: string | null, accountFailover?: boolean) => boolean) | undefined; held: Set<string>; }}
 * The readiness predicate and the reason a job is held, when applicable.
 */
export const satelliteReadiness = keys => {
  const offered = new Set(keys);
  /**
   * @param {string} prefix - Target
   * @returns {boolean}
   * True when at least one advertised key belongs to the requested target.
   */
  const offers = prefix => keys?.some(key => key.startsWith(prefix)) ?? false;
  /** @type {Set<string>} */
  const held = new Set();
  /** @param {string} provider - Effective provider
   * @param {string|null} pinned - Job pin
   * @param {boolean} [accountFailover] - Another managed account may run it
   * @returns {boolean}
   * True when the target has no outstanding terms under the offered protocol.
   */
  const check = (provider, pinned, accountFailover = false) => {
    let key = pinned ? `${provider}:${pinned}` : provider;
    if (pinned && accountFailover) {
      // Another account stands in only if Automatic runs may use it, and the
      // CLI's own login never does.
      const automatic = !offered.has(provider) && offers(`ready:${provider}:`);
      if (automatic || offered.has(`ready:${key}`)) {
        return true;
      }
      if (!offered.has(key) && offers(`${provider}:`)) {
        key = provider;
      }
    }
    if (!offered.has(key)) {
      return !pinned || offered.has(`ready:${key}`);
    }
    held.add(key);
    return false;
  };
  return { satelliteReady: keys && check, held };
};

/** Only mark targets actually encountered in the primary's queue.
 * @param {LeaseRequest} request - Satellite account picker
 * @param {string[]|undefined} pending - Local offer
 * @param {string[]} [held] - Targets the primary skipped
 */
export const recordHeldTerms = async ({ accounts }, pending, held) => {
  for (const key of pending ?? []) {
    if (!accounts || key.startsWith('ready:') || !held?.includes(key)) {
      continue;
    }
    const [provider, pinned] = key.split(':');
    if (pinned) {
      await accounts.ready(provider, pinned);
    } else {
      await automaticReady(accounts, provider, true);
    }
  }
};

/**
 * An older satellite refuses the whole policy of a queue with a setting it does
 * not know, so `jobChecks` and `localRepairModel`, which only the leader reads,
 * stay here. The job's grant says when the shorter
 * list applies. What hooks may reach goes apart (`hookEgress`).
 *
 * @param {Project} project - The job's project
 * @returns {Project} It, as a satellite gets it
 */
export const satelliteProject = project => {
  const providerOverrides = /** @type {Record<string, any>} */ (
    structuredClone(project.providerOverrides)
  );
  delete providerOverrides.mergeQueue?.firstFixModel;
  delete providerOverrides.land?.firstFixModel;
  delete providerOverrides.mergeQueue?.jobChecks;
  delete providerOverrides.land?.jobChecks;
  delete providerOverrides.mergeQueue?.checkReaders;
  delete providerOverrides.land?.checkReaders;
  delete providerOverrides.mergeQueue?.localRepairModel;
  delete providerOverrides.land?.localRepairModel;
  delete providerOverrides.gitPolicy?.hookNetwork;
  delete providerOverrides.gitPolicy?.hookHosts;

  return { ...project, providerOverrides };
};
