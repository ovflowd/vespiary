import { KV_NAMESPACE } from '../constants.mjs';
import { lookUpAdvisories, withAdvisories } from './lookup.mjs';
import { advisoryTargets } from './targets.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { UpdateItem, UpdatesDeps } from '../types.d.ts' */
/** @import { AdvisoryCache, AdvisoryStatus } from './types.d.ts' */

/**
 * The key of a node's advisory cache in the updates namespace.
 *
 * @param {string} nodeId - The node
 * @returns {string} The key
 */
export const advisoryCacheKey = nodeId => `advisories:${nodeId}`;

/** What a report says while `updates.advisories` is off. */
const OFF = Object.freeze({ enabled: false, checkedAt: null, error: null });

/**
 * Adds the known advisories of their installed versions to a node's
 * components, from the cache or, when due, OSV and the Node.js security
 * database. Never throws: a lookup that fails leaves the components as they
 * are and says so in the status. With `updates.advisories` off it asks
 * nothing and forgets what it knew.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {{ deps: UpdatesDeps, items: UpdateItem[], now: number, force: boolean }}
 * scan - The system, the components, the time and whether Check now asked
 * @returns {Promise<{ items: UpdateItem[], status: AdvisoryStatus }>} The
 * components and how the lookup went
 */
export const scanAdvisories = async (ctx, { deps, items, now, force }) => {
  const key = advisoryCacheKey(ctx.nodeId);

  try {
    const settings = await ctx.services.settings.get('updates');

    if (!settings.advisories) {
      await ctx.services.kv.delete(KV_NAMESPACE, key);

      return { items, status: { ...OFF } };
    }

    /** @type {AdvisoryCache | undefined} */
    const stored = await ctx.services.kv.get(KV_NAMESPACE, key);
    const targets = await advisoryTargets(deps, items);
    const cache = await lookUpAdvisories({
      deps,
      targets,
      cache: stored ?? { entries: {} },
      now,
      force,
    });

    await ctx.services.kv.set(KV_NAMESPACE, key, cache);

    return withAdvisories(items, targets, cache);
  } catch (error) {
    ctx.log.warn({ err: error }, 'advisory lookup failed');

    return {
      items,
      status: {
        enabled: true,
        checkedAt: null,
        error: 'the advisory lookup failed',
      },
    };
  }
};
