import { isDeepStrictEqual } from 'node:util';

import { fromJson } from '#store/columns.mjs';

import { validateTargets } from './queue/model.mjs';

/** @import { Settings, SettingsSection } from '#config/types.d.ts' */
/** @import { SettingsDeps } from './types.d.ts' */

/**
 * Sections whose writes must serialize with project model changes and with one
 * another: each is checked against the others as they are stored.
 * @param {SettingsSection} section - The section being written
 * @returns {boolean} Whether the section affects job targets
 */
export const affectsTargets = section =>
  section === 'swarm' || section === 'providers' || section === 'orchestrator';

/**
 * Validates inherited targets against the complete settings write.
 *
 * @param {SettingsDeps} deps - The store
 * @param {Settings} original - Stored settings
 * @param {Settings} proposed - Proposed settings
 */
export const validateRouting = async (deps, original, proposed) => {
  // Resume must check legacy fallback choices before scheduling new jobs.
  const previous =
    !original.swarm.maxConcurrentJobs && proposed.swarm.maxConcurrentJobs
      ? { ...original, swarm: { ...original.swarm, fallbacks: [] } }
      : original;
  const keys = /** @type {const} */ ([
    'provider',
    'model',
    'effort',
    'nodeModels',
    'fallbacks',
    'fallbackEfforts',
  ]);
  if (
    keys.every(key =>
      isDeepStrictEqual(previous.swarm[key], proposed.swarm[key])
    ) &&
    isDeepStrictEqual(previous.providers, proposed.providers)
  ) {
    return;
  }
  validateTargets(proposed, {}, previous);
  const projects = await deps.store.all(
    'SELECT provider_overrides FROM projects WHERE provider_overrides IS NOT NULL'
  );
  for (const project of projects) {
    validateTargets(
      proposed,
      fromJson(project.provider_overrides, {}) ?? {},
      previous
    );
  }
};
