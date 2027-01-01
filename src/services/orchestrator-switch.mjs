// A project's own "Allow orchestrator to approve". It is not part of
// `providerOverrides`: an earlier release rewrites those without what it does
// not know, which would take an explicit "off" away.

import { deleteKey, getValue, getValues, setValue } from './kv.mjs';

/** @import { ServiceDeps, SettingsService } from './types.d.ts' */
/** @typedef {{own:boolean|null,allowed:boolean}} Switch */

export const SWITCH_NAMESPACE = 'landing.orchestrator';

/** @param {any} stored - What the store holds for a project
 * @returns {boolean|undefined} Its own value, off if it cannot be read, none
 * where the default applies */
export const switchValue = stored =>
  stored === undefined ? undefined : stored?.on === true;

/** @param {ServiceDeps} deps - The store
 * @param {string} id - Project
 * @returns {Promise<boolean|undefined>} The project's own value */
export const ownSwitch = async (deps, id) => {
  const stored = await getValue(deps, SWITCH_NAMESPACE, id);
  return switchValue(stored);
};

/** @param {ServiceDeps} deps - The store, inside the write
 * @param {string} id - Project
 * @param {boolean|null} on - Its own value, null to follow the default
 * @returns {Promise<void>} */
export const storeSwitch = async (deps, id, on) => {
  if (on === null) {
    await deleteKey(deps, SWITCH_NAMESPACE, id);
    return;
  }
  await setValue(deps, {
    namespace: SWITCH_NAMESPACE,
    key: id,
    value: { on },
  });
};

/** @param {ServiceDeps & {settings: SettingsService}} deps - Store and settings
 * @param {string[]} ids - Projects
 * @returns {Promise<Map<string,Switch>>} Each one's own value and what applies */
export const switchesFor = async (deps, ids) => {
  const { orchestratorApproves } = await deps.settings.get('landing');
  const stored = await getValues(deps, SWITCH_NAMESPACE, ids);
  return new Map(
    ids.map(id => {
      const own = switchValue(stored.get(id));
      return [
        id,
        { own: own ?? null, allowed: own ?? orchestratorApproves === true },
      ];
    })
  );
};
