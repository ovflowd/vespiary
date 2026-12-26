import { MINUTE_MS } from '#core/constants.mjs';

import { localApiUrl } from '../agent-access.mjs';

/** @import { ExecutorRuntime, TrackedJob } from '../types.d.ts' */

/** How long the token the executor's own commit signs with lives. */
const COMMIT_TOKEN_TTL_MS = 10 * MINUTE_MS;

/** Nothing to revoke. */
const NO_ACCESS = Object.freeze({
  env: {},
  /**
   * Revokes nothing.
   *
   * @returns {Promise<void>}
   */
  revoke: async () => {},
});

/**
 * The API access the executor's own commit signs with, for a key Vespiary
 * holds: the job's agent token on a satellite, else a short-lived job token.
 * The token of the lease goes with it, because the signer of another node
 * signs a candidate only for the node that holds the job.
 * Only a job leased before 0.2 needs the latter, so it can go in a later
 * release.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {boolean} needed - Whether the commit signs through the API at all
 * @returns {Promise<{ env: Record<string, string>, revoke: () => Promise<void> }>}
 * The environment the commit runs with, and how to revoke the token
 */
export const commitAccess = async (runtime, item, needed) => {
  const { agent } = item.state.job;
  if (!needed) {
    return NO_ACCESS;
  }

  if (agent) {
    return {
      env: {
        VESPIARY_URL: agent.mcpUrl.replace(/\/mcp\/?$/, ''),
        VESPIARY_TOKEN: agent.token,
        VESPIARY_LEASE: item.token,
      },
      revoke: NO_ACCESS.revoke,
    };
  }

  const url = await localApiUrl(runtime);
  if (!url) {
    return NO_ACCESS;
  }

  const { tokens } = runtime.ctx.services;
  const created = await tokens.create({
    label: `job ${item.id} commit`,
    role: 'agent',
    ttl: COMMIT_TOKEN_TTL_MS,
    scope: `job:${item.id}`,
  });

  return {
    env: {
      VESPIARY_URL: url,
      VESPIARY_TOKEN: created.token,
      VESPIARY_LEASE: item.token,
    },
    /**
     * Revokes the commit's token.
     *
     * @returns {Promise<void>}
     */
    revoke: async () => {
      await tokens.revoke(created.id);
    },
  };
};
