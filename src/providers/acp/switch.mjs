// Whether jobs use the ACP adapter: one switch for the cluster, off until an
// owner turns it on. It is not part of the settings, as an older cluster member
// reads a whole section's defaults when it meets a key it does not know.

/** @import { Services } from '#services/types.d.ts' */

const NAMESPACE = 'providers.acp';
const KEY = 'claude';

/**
 * @param {Pick<Services, 'kv'>} services - The key/value store
 * @returns {Promise<boolean>} Whether jobs use the adapter
 */
export const acpEnabled = async ({ kv }) => {
  const stored = await kv.get(NAMESPACE, KEY);

  return stored?.on === true;
};

/**
 * @param {Pick<Services, 'kv'>} services - The key/value store
 * @param {boolean} on - Whether jobs use the adapter from now on
 * @returns {Promise<void>}
 */
export const setAcpEnabled = async ({ kv }, on) => {
  await kv.set(NAMESPACE, KEY, { on });
};
