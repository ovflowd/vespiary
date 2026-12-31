import { join } from 'node:path';

import { settingsInForce } from '#cluster/primary-rules.mjs';
import { MINUTE_MS } from '#core/constants.mjs';
import { localUrl } from '#core/net.mjs';
import { hunkJob } from '#git/queue/repair-policy.mjs';
import { GATE_CONFIG_FILE } from '#security/constants.mjs';
import { gateHookArgv } from '#security/gate.mjs';

import { TOKEN_TTL_SLACK_MS } from './constants.mjs';
import { chmodNoFollow } from './files.mjs';
import { isCauseJob } from './integration-job.mjs';
import { assertHooks } from './launcher-health.mjs';
import { saveState } from './state.mjs';

/**
 * @import {
 *   AgentEndpoint,
 *   ExecutorRuntime,
 *   TrackedJob,
 * } from './types.d.ts'
 */

/**
 * Base URL of this node's API as seen by local agents.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Promise<string | null>} The URL, or null when it is not known (port
 * 0, no publicUrl)
 */
export const localApiUrl = async runtime => {
  if (runtime.apiUrl !== undefined) {
    return runtime.apiUrl;
  }

  const { ctx } = runtime;
  const bound = ctx.url();
  if (bound) {
    return bound;
  }

  const { host, port } = ctx.config.listen;
  if (port) {
    return localUrl(host, port);
  }

  const instance = await ctx.services.settings.get('instance');

  return instance.publicUrl?.replace(/\/$/, '') ?? null;
};

/**
 * How a job's agent reaches Vespiary's MCP and API. A satellite's job comes
 * with access to the primary's MCP; elsewhere this node mints a job-scoped
 * token that outlives the job's timeout. A job that only resolves hunks gets none,
 * nor one that reads a stranger's log: it can start, send and remember nothing.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {number} jobTimeoutMin - `swarm.jobTimeoutMin`
 * @returns {Promise<AgentEndpoint | null>} The API base URL, MCP endpoint and
 * token, or null when there is no way in
 */
export const agentAccess = async (runtime, item, jobTimeoutMin) => {
  const { job } = item.state;
  if (hunkJob(job) || isCauseJob(job)) {
    return null;
  }
  let url = job.agent?.mcpUrl.replace(/\/mcp\/?$/, '') ?? null;
  if (!job.agent) {
    url = await localApiUrl(runtime);
  }

  let token = job.agent?.token ?? null;
  if (!token && url) {
    const created = await runtime.ctx.services.tokens.create({
      label: `job ${job.id}`,
      role: 'agent',
      ttl: jobTimeoutMin * MINUTE_MS + TOKEN_TTL_SLACK_MS,
      scope: `job:${job.id}`,
    });
    await runtime.ctx.services.memories.grant(created.id);
    token = created.token;
    item.state.tokenId = created.id;
    await saveState(runtime.paths, item);
  }

  if (!url || !token) {
    return null;
  }

  return { url, token, mcpUrl: job.agent?.mcpUrl ?? `${url}/mcp` };
};

/**
 * The gate hook the agent's tool calls go through, when the gate is on.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {AgentEndpoint | boolean | null} gated - How the agent reaches the
 * API, or whether it has a gate without that
 * @param {string} provider - Job provider
 * @returns {Promise<string[] | null>} The hook's argv, or null without a gate
 */
export const gateCommand = async (runtime, gated, provider) => {
  const { security } = await settingsInForce(runtime.ctx);
  if (provider !== 'claude' || !security.gate.enabled || !gated) {
    return null;
  }

  const configFile = join(runtime.paths.home, GATE_CONFIG_FILE);
  if (runtime.isolated) {
    await chmodNoFollow(configFile, 0o640);
  }

  assertHooks(runtime.paths.home);
  return gateHookArgv({ scope: 'job', configFile });
};
