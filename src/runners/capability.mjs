import { RUNNER_KINDS } from './kinds.mjs';

/** @import { Services } from '#services/types.d.ts' */

/**
 * What a node offers as remote runners, for the node capabilities view: its
 * pools with their state and size. The thin hook between nodes and runners;
 * everything else about runners stays in `src/runners`.
 *
 * @param {Services} services - The service layer
 * @param {string} nodeId - The node
 * @returns {Promise<{ enabled: boolean, pools: { name: string,
 * kind: string, experimental: boolean, state: string, busy: number,
 * slots: number }[] }>} The capability
 */
export const runnerCapability = async (services, nodeId) => {
  const pools = await services.runners.listPools({ nodeId });

  return {
    enabled: pools.some(pool => pool.desired === 'running'),
    pools: pools.map(pool => ({
      name: pool.name,
      kind: pool.kind,
      experimental: RUNNER_KINDS[pool.kind]?.experimental ?? false,
      state: pool.status.state,
      busy: pool.status.busy ?? 0,
      slots: pool.instances,
    })),
  };
};
