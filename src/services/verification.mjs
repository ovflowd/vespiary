import { requiresVerification } from '#providers/registry.mjs';

import { getValue, setValue } from './kv.mjs';
/** @import {ServiceDeps,Account} from './types.d.ts' */
/**
 * @param {ServiceDeps} deps - Store and clock
 * @param {string} provider - Provider id
 * @param {string|null} id - Account or default home
 * @param {boolean} ok - Result of a real run
 */
export const verifyRun = (deps, provider, id, ok) =>
  setValue(deps, {
    namespace: `provider-verification:${deps.nodeId}`,
    key: `${provider}:${id ?? ''}`,
    value: ok ? deps.clock.now() : null,
  });

/**
 * @param {ServiceDeps} deps - Store and clock
 * @param {string} provider - Provider id
 * @param {Account|undefined} account - Selected credential
 * @param {number | {hours:number,allowLogin:boolean}} policy - Maximum age and whether a healthy login suffices
 */
export const verified = async (deps, provider, account, policy) => {
  const { hours, allowLogin } =
    typeof policy === 'number' ? { hours: policy, allowLogin: false } : policy;
  const at = await getValue(
    deps,
    `provider-verification:${deps.nodeId}`,
    `${provider}:${account?.id ?? ''}`
  );
  if (allowLogin && !requiresVerification(provider) && !account?.secret.set) {
    return at !== null;
  }
  const now = deps.clock.now();
  return (
    Number.isSafeInteger(at) &&
    at <= now &&
    now - at < hours * 3600000 &&
    (!account || at >= account.createdAt)
  );
};
