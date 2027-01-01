import { projectAdoption } from '#git/queue/adoption.mjs';
import { leftBehind } from '#git/queue/legacy-lanes.mjs';
import { laneBases, laneFor, policyFor } from '#git/queue/policy.mjs';
import { underTerms } from '#git/queue/terms.mjs';
import { fromJson } from '#store/columns.mjs';

import { createKvService } from '../kv.mjs';

/** @import { Lane } from '#git/queue/types.d.ts' */
/** @import { Project, ServiceDeps, Services } from '../types.d.ts' */

/**
 * Reads the current queues as adoption would leave them, with historical
 * queues kept for their outcomes.
 * @param {ServiceDeps & {settings: Services['settings']}} deps - The store and settings
 * @param {Project} project - The project
 * @param {Map<string, Lane>} lanes - Its stored queues, by storage key
 * @returns {Promise<{projected: Map<string, Lane>, current: Set<string>} | null>} The queues and the keys in use
 */
export const taskLanes = async (deps, project, lanes) => {
  const { settings, clock, store } = deps;
  /**
   * Reads the source recorded by a job in a legacy queue.
   * @param {string} id - The job
   * @returns {Promise<{metadata: Record<string, unknown>}>} Its metadata
   */
  const legacyJob = async id => {
    const row = await store.get('SELECT metadata FROM jobs WHERE id = ?', [id]);
    return { metadata: fromJson(row?.metadata, {}) };
  };
  const ctx = {
    services: { settings, kv: createKvService(deps), jobs: { get: legacyJob } },
  };
  const policy = await policyFor(ctx, project);
  const { enabled } = policy;
  // A queue kept for its entries still has a place for them.
  const bases = laneBases(policy);

  if (
    !enabled ||
    bases.length === 0 ||
    project.sourceKind !== 'git' ||
    !project.pushBranches
  ) {
    return null;
  }

  const current = new Set();

  // Both retained addresses can match the same legacy row. Each adoption
  // consumes its rows before the worker goes on to the next address.
  const projected = new Map(lanes);
  for (const base of bases) {
    const identity = await laneFor(ctx, project, base);
    const { key, terms } = identity;
    const stored = projected.get(key);
    const rows = await leftBehind(ctx, project, identity, projected);

    current.add(key);
    if (rows.length) {
      const { next } = projectAdoption(identity, stored, rows, clock.now());
      for (const row of rows) {
        projected.delete(row.key);
      }
      projected.set(key, next);
    } else if (stored) {
      projected.set(key, underTerms(stored, terms));
    }
  }

  return { projected, current };
};
