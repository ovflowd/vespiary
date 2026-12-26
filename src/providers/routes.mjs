import { z } from 'zod';

import { authOf } from '#api/auth/caller.mjs';
import { requireRead } from '#api/auth/guard.mjs';
import { visibleProject } from '#api/auth/scope/visibility.mjs';
import { idParams, validate } from '#api/validation.mjs';
import { jobTotal, ownJobCapacity } from '#executor/capacity.mjs';

import { DETECT_REFRESH_FLOOR_MS } from './constants.mjs';
import { loginInstructions, registerLoginRoutes } from './login-routes.mjs';
import { loginNeeded } from './login.mjs';
import { detectQuery, modelsRoute } from './model-routes.mjs';
import { providerRoles } from './provider-roles.mjs';
import { getProvider, listProviders } from './registry.mjs';
import { registerSessionRoutes } from './session-routes.mjs';

/** @import { JobTarget } from './provider-roles.mjs' */
/** @import { FastifyInstance, FastifyRequest } from 'fastify' */
/** @import { JobCapacity } from '#executor/types.d.ts' */
/** @import { Settings } from '#config/types.d.ts' */
/** @import { Account } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { LoginSessions } from './login-sessions.mjs' */
/** @import { Detector, ProviderAdapter, ProviderStatus } from './types.d.ts' */

export const providerListQuery = detectQuery.extend({
  project: z.string().min(1).optional(),
  nodeAffinity: z.string().min(1).optional(),
});

/**
 * @param {ModuleContext} ctx - Daemon services
 * @param {FastifyRequest} request - Provider list request
 * @returns {Promise<{ refresh: boolean;
 * target?: undefined;
 * } | { refresh: boolean;
 * target: { overrides: Record<string, unknown>;
 * nodeAffinity: string | undefined;
 * };
 * }>} Refresh options and any project-specific target overrides.
 */
const listOptions = async (ctx, request) => {
  const { refresh, project, nodeAffinity } = validate(
    providerListQuery,
    request.query
  );
  if (!project) {
    return { refresh };
  }
  const { providerOverrides } = await visibleProject(
    ctx.services,
    authOf(request),
    project
  );
  return { refresh, target: { overrides: providerOverrides, nodeAffinity } };
};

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
 * @param {{node:NodeInfo,target?:JobTarget}} context - Host and job defaults
 * @returns {Record<string, unknown>} The status the API returns
 */
const describeProvider = (
  adapter,
  all,
  { detected, login },
  { node, target }
) => {
  const settings =
    all.providers[/** @type {keyof Settings['providers']} */ (adapter.id)];
  return {
    id: adapter.id,
    label: adapter.label,
    enabled: settings.enabled,
    capabilities: adapter.capabilitiesFor(settings, detected),
    credentialEnv: adapter.credentialEnv,
    detected,
    login: { ...login, needed: needsLogin(adapter, all, node) },
    node,
    ...providerRoles(adapter, all, detected, target),
  };
};

/**
 * Mounts the provider status routes, the CLI login instructions and the
 * guided sign-ins.
 *
 * @param {FastifyInstance} app - The API's Fastify instance
 * @param {ModuleContext} ctx - The module context
 * @param {Detector} detector - The caching detector
 * @param {LoginSessions} logins - The node's sign-ins
 */
export const registerProviderRoutes = (app, ctx, detector, logins) => {
  registerLoginRoutes(app, ctx, logins);
  registerSessionRoutes(app, logins);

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
    const { refresh, target } = await listOptions(ctx, request);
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
      providers.push(describeProvider(adapter, all, status, { node, target }));
    }

    return { node, providers, defaultMode: all.swarm.defaultMode };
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

    return describeProvider(adapter, all, status, { node });
  });

  app.get('/providers/:id/models', { preHandler: requireRead() }, request =>
    modelsRoute(ctx, detector, request)
  );

  app.get(
    '/accounts/:id/login',
    { preHandler: requireRead() },
    async request => {
      const { id } = validate(idParams, request.params);
      const account = await ctx.services.accounts.get(id);

      return loginInstructions(ctx, account);
    }
  );
};
