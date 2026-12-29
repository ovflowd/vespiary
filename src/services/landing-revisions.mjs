import { isDeepStrictEqual } from 'node:util';

import { getValue, setValue } from './kv.mjs';

/** @import {Settings} from '#config/types.d.ts' */
/** @import {ServiceDeps,KvService} from './types.d.ts' */

const rules = 'landing.rules';
const authority = 'landing.authority';

/** @param {Settings['swarm']} swarm - Instance defaults
 * @returns {Record<string,unknown>} Rules a project can inherit */
const defaults = ({ review, provider, mergeQueue }) => ({
  enabled: review.enabled,
  convergence: review.convergence,
  autoShipWhenTriaged: review.autoShipWhenTriaged,
  maxRounds: review.maxRounds,
  softLimit: review.softLimit,
  provider: review.provider ?? provider,
  repairModels: mergeQueue?.repair.models ?? [],
});

/** Record the last change of each rule in the settings transaction. A later
 * restoration must still invalidate grants even when the leader was offline.
 * @param {ServiceDeps} deps - Store
 * @param {Settings['swarm']} before - Previous defaults
 * @param {Settings['swarm']} after - New defaults
 * @param {number} version - New swarm version */
export async function recordRuleChanges(deps, before, after, version) {
  const previous = defaults(before);
  const changed = Object.entries(defaults(after)).filter(
    ([key, value]) => !isDeepStrictEqual(previous[key], value)
  );
  if (changed.length) {
    const revisions = await getValue(deps, rules, 'swarm');
    await setValue(deps, {
      namespace: rules,
      key: 'swarm',
      value: {
        ...revisions,
        ...Object.fromEntries(changed.map(([key]) => [key, version])),
      },
    });
  }
}

/** @param {ServiceDeps} deps - Store
 * @returns {Promise<Record<string,number>>} Last swarm version changing each rule */
export const ruleRevisions = async deps => {
  const versions = await getValue(deps, rules, 'swarm');
  return versions ?? {};
};

/** @param {ServiceDeps} deps - Store with the person locked
 * @param {string} id - Former owner */
export async function endAuthority(deps, id) {
  const key = `person:${id}`;
  const previous = await getValue(deps, authority, key);
  await setValue(deps, {
    namespace: authority,
    key,
    value: (previous ?? 0) + 1,
  });
}

/** @param {KvService} kv - Store
 * @param {string} actor - Grant giver
 * @returns {Promise<number>} Number of times the person lost authority */
export const authorityRevision = async (kv, actor) => {
  const revision = await kv.get(authority, actor);
  return revision ?? 0;
};
