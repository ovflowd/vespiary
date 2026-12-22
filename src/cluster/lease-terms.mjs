import { PROVIDER_IDS } from '#config/constants.mjs';

/** @import { LeaseRequest } from './types.d.ts' */

/** Preview automatic and pinned targets without turning polling into use.
 * @param {LeaseRequest} request - Satellite account picker and capacity
 * @param {boolean} [supported] - Primary accepts per-target holds
 */
export const termsOffer = async ({ accounts, providerLimits }, supported) => {
  if (!accounts) {
    return { providerLimits };
  }
  const pendingTerms = [];
  for (const provider of PROVIDER_IDS) {
    const ready = await accounts.ready(provider, null, false);
    if (!ready) {
      pendingTerms.push(provider);
    }
  }
  // Keep the existing wire format. Older primaries ignore ready markers.
  const enabled = await accounts.list({ enabled: true });
  for (const { provider, id } of enabled) {
    const ready = await accounts.ready(provider, id, false);
    const key = `${provider}:${id}`;
    if (!ready) {
      pendingTerms.push(key);
    } else if (supported) {
      const selected = await accounts.resolve(provider, { pinned: id });
      if (!selected.reason) {
        pendingTerms.push(`ready:${key}`);
      }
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
 */
export const satelliteReadiness = keys => {
  const offered = new Set(keys);
  /** @type {Set<string>} */
  const held = new Set();
  /** @param {string} provider - Effective provider
   * @param {string|null} pinned - Job pin */
  const check = (provider, pinned) => {
    const key = pinned ? `${provider}:${pinned}` : provider;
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
    if (!key.startsWith('ready:') && held?.includes(key)) {
      const [provider, pinned] = key.split(':');
      await accounts?.ready(provider, pinned ?? null);
    }
  }
};
