import { z } from 'zod';

import { requireRead } from '#api/auth/guard.mjs';
import { authOf, idParams, queryFlag, validate } from '#api/helpers.mjs';
import { jobTotal, ownJobCapacity } from '#executor/capacity.mjs';

import { verified } from './conformance/routes.mjs';
import { DETECT_REFRESH_FLOOR_MS } from './constants.mjs';
import { checkLocalTools } from './local/tools.mjs';
import { loginNeeded } from './login.mjs';
import { getProvider, listProviders } from './registry.mjs';
import { adapterRoleProblem } from './roles.mjs';

/** @import {FastifyInstance} from 'fastify' */
/** @import {JobCapacity} from '#executor/types.d.ts' */
/** @import { Settings } from '#config/types.d.ts' */
/** @import { Account } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import {Detector,ProviderAdapter,ProviderStatus} from './types.d.ts' */
export const detectQuery = z.strictObject({ refresh: queryFlag });

/**
 * @typedef {object} NodeInfo
 * @property {string} id - The node id
 * @property {string} name - `cluster.nodeName`
 * @property {string} mode - `cluster.mode`
 * @property {string} platform - `process.platform`, which decides the
 * providers its jobs can use
 * @property {number} capacity - How many jobs it runs at once, before runner
 * slots take theirs: 0 without the `agents` capability
 * @property {JobCapacity} jobCapacity - The limit it applies and where it
 * comes from
 */

/**
 * The node a status describes: logins live in each node's
 * `$VESPIARY_HOME/accounts/`, so one node's answer says nothing of another's.
 *
 * @param {ModuleContext} ctx - The module context
 * @returns {Promise<NodeInfo>} This node
 */
const nodeInfo = async ctx => {
  const { cluster } = ctx.config;
  // A node that runs no agents needs no login, like one with capacity 0.
  const jobCapacity = await ownJobCapacity(ctx);

  return {
    id: ctx.nodeId,
    name: cluster.nodeName,
    mode: cluster.mode,
    platform: process.platform,
    capacity: jobTotal(jobCapacity) ?? 0,
    jobCapacity,
  };
};

/**
 * Whether this node needs the provider signed in, by the rule doctor shares.
 * A disabled provider never does; clients tell that case apart by `enabled`.
 *
 * @param {ProviderAdapter} adapter - The provider
 * @param {Settings} all - Every settings section
 * @param {NodeInfo} node - This node
 * @returns {boolean} True when a missing login here is a problem
 */
const needsLogin = (adapter, all, node) => {
  const settings =
    all.providers[/** @type {keyof Settings['providers']} */ (adapter.id)];

  return (
    settings.enabled &&
    loginNeeded({
      mode: node.mode,
      capacity: node.capacity,
      provider: adapter.id,
      orchestrates:
        all.orchestrator.enabled && all.orchestrator.provider === adapter.id,
    })
  );
};

/**
 * A provider's status: its settings, capabilities, detection and whether it
 * can fill each role.
 *
 * @param {ProviderAdapter} adapter - The provider
 * @param {Settings} all - Every settings section
 * @param {ProviderStatus} status - What detection found, and the login
 * @param {{node:NodeInfo,ctx:ModuleContext}} host - Node context
 */
const describeProvider = async (
  adapter,
  all,
  { detected, login },
  { node, ctx }
) => {
  const settings =
    all.providers[/** @type {keyof Settings['providers']} */ (adapter.id)];
  const orchestratorModel =
    all.orchestrator.provider === adapter.id ? all.orchestrator.model : null;
  const swarmModel =
    settings.preferredModels[0] ??
    (all.swarm.provider === adapter.id ? all.swarm.model : null);
  const providers = all.providers;
  await checkLocalTools(detected, swarmModel);
  await checkLocalTools(detected, orchestratorModel);

  const verification = await verified(ctx, adapter.id, {
    orchestrator: adapterRoleProblem(
      adapter,
      {
        role: 'orchestrator',
        model: orchestratorModel,
        mode:
          adapter.id === 'copilot' && all.orchestrator.provider !== adapter.id
            ? 'headless'
            : all.orchestrator.mode,
        providers,
      },
      detected
    ),
    swarm: adapterRoleProblem(
      adapter,
      { role: 'swarm', model: swarmModel, jobMode: 'rw', providers },
      detected
    ),
    research: adapterRoleProblem(
      adapter,
      { role: 'swarm', model: swarmModel, jobMode: 'ro', providers },
      detected
    ),
  });
  return {
    id: adapter.id,
    label: adapter.label,
    enabled: settings.enabled,
    capabilities: {
      ...adapter.capabilitiesFor(settings, detected),
      orchestrator: verification.roles.orchestrator === null,
      swarm: verification.roles.swarm === null,
    },
    credentialEnv: adapter.credentialEnv,
    detected,
    login: { ...login, needed: needsLogin(adapter, all, node) },
    node,
    ...verification,
  };
};

/**
 * @param {FastifyInstance} app - API
 * @param {ModuleContext} ctx - Node
 * @param {Detector} detector - Detection cache
 */
export function registerStatus(app, ctx, detector) {
  /**
   * Detects a provider and its login with this node's enabled accounts.
   *
   * @param {ProviderAdapter} adapter - The provider
   * @param {Settings} all - Every settings section
   * @param
   * {{ accounts: Account[], force: boolean, admin: boolean }}
   * opts - The accounts, whether to skip the cache and whether an admin asks
   * @returns {Promise<ProviderStatus>} The detection and the login
   */
  const statusOf = (adapter, all, { accounts, force, admin }) =>
    detector.status(adapter.id, all.providers, {
      accounts,
      home: ctx.paths.home,
      force,
      // A refresh runs the CLI in every login account's home, so only an
      // admin may set that off at will.
      refreshFloorMs: admin ? 0 : DETECT_REFRESH_FLOOR_MS,
    });

  app.get('/providers', { preHandler: requireRead() }, async request => {
    const { refresh } = validate(detectQuery, request.query);
    const all = await ctx.services.settings.getAll();
    const accounts = await ctx.services.accounts.list({ enabled: true });
    const node = await nodeInfo(ctx);
    const providers = [];
    for (const adapter of listProviders()) {
      const status = await statusOf(adapter, all, {
        accounts,
        force: refresh,
        admin: authOf(request).role === 'admin',
      });
      const row = await describeProvider(adapter, all, status, { node, ctx });
      providers.push(row);
    }

    return { node, providers };
  });

  app.get('/providers/:id', { preHandler: requireRead() }, async request => {
    const { id } = validate(idParams, request.params);
    const { refresh } = validate(detectQuery, request.query);
    const adapter = getProvider(id);
    const all = await ctx.services.settings.getAll();
    const accounts = await ctx.services.accounts.list({
      provider: adapter.id,
      enabled: true,
    });
    const status = await statusOf(adapter, all, {
      accounts,
      force: refresh,
      admin: authOf(request).role === 'admin',
    });

    const node = await nodeInfo(ctx);

    return describeProvider(adapter, all, status, { node, ctx });
  });
}
