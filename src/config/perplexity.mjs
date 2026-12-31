import { invalid } from '#core/errors.mjs';

import { isPlainObject } from './plain-object.mjs';

/** @import { SeedServices } from './types.d.ts' */

/** Turns Perplexity on: it is off until somebody chooses it. */
export const PERPLEXITY_ON = Object.freeze({ perplexity: { enabled: true } });

/**
 * @param {unknown} targets - Fallback or merge repair provider specifications
 * @returns {boolean} Whether a target uses Perplexity
 */
const targetsPerplexity = targets =>
  Array.isArray(targets) &&
  targets.some(
    spec => typeof spec === 'string' && spec.split(':', 1)[0] === 'perplexity'
  );

/**
 * @param {unknown} settings - Role settings or project overrides, stored or
 * from a seed
 * @returns {boolean} Whether a role, a fallback or a repair depends on
 * Perplexity
 */
export const selectsPerplexity = settings => {
  if (!isPlainObject(settings)) {
    return false;
  }
  const review = isPlainObject(settings.review) ? settings.review : {};
  // Before it was called mergeQueue, a project kept its queue under `land`.
  const queues = [settings.mergeQueue, settings.land].filter(isPlainObject);
  const targets = [settings, review, review.reviewer, review.fix];
  for (const list of [settings.instances, settings.nodeModels]) {
    if (Array.isArray(list)) {
      targets.push(...list);
    }
  }
  return (
    targets.some(
      item => isPlainObject(item) && item.provider === 'perplexity'
    ) ||
    [
      settings.fallbacks,
      settings.repairModels,
      [settings.firstFixModel, ...queues.map(queue => queue.firstFixModel)],
      ...queues.flatMap(({ repairModels, repair }) => [
        repairModels,
        isPlainObject(repair) && repair.models,
      ]),
    ].some(targetsPerplexity)
  );
};

/**
 * Whether choosing Perplexity for a role has to turn it on too. Providers that
 * somebody has set up already are not changed behind their back.
 * @param {SeedServices['settings']} settings - Settings service
 * @param {boolean} fresh - Whether the providers may be written
 * @returns {Promise<boolean>} Whether to add `PERPLEXITY_ON` to the write
 */
export const needsPerplexityOn = async (settings, fresh) => {
  const { perplexity } = await settings.get('providers');
  if (perplexity.enabled) {
    return false;
  }
  if (!fresh) {
    throw invalid(
      'Enable Perplexity (providers.perplexity.enabled) before selecting it for a role'
    );
  }
  return true;
};
