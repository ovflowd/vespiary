import { z } from 'zod';

import { audit } from '#api/audit.mjs';
import { requireAdmin, requireRead } from '#api/auth/guard.mjs';
import { validate } from '#api/validation.mjs';
import { which } from '#cli/system.mjs';
import { missingCliMessage } from '#core/cli-missing.mjs';
import { conflict, unavailable } from '#core/errors.mjs';
import { redactDeep } from '#core/logger.mjs';
import { stripHomeWrites } from '#executor/home-writes.mjs';
import { AGENT_NAMES } from '#providers/install-plan.mjs';
import { getRequest, withNodeLock } from '#updates/state.mjs';

import { commandRepair } from './login-cli.mjs';
import { canSupervise, localPlan, runInstaller } from './login-install.mjs';
import { getProvider } from './registry.mjs';

/** @import { FastifyInstance } from 'fastify' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Detector } from './types.d.ts' */

const tools = /** @type {const} */ ([...AGENT_NAMES, 'gh', 'glab']);
export const loginToolParams = z.strictObject({ id: z.enum(tools) });

/**
 * Reads the latest command overrides before probing PATH.
 *
 * @param {ModuleContext} ctx - This node
 * @param {NodeJS.ProcessEnv} env - CLI search path
 * @returns {Promise<{canInstall: boolean, id: (typeof tools)[number],
 * installed: boolean, message: string | null, command: string | null}[]>}
 * The observed installation state and install eligibility for each tool.
 */
const inspect = async (ctx, env) => {
  const providers = await ctx.services.settings.get('providers');
  return Promise.all(
    tools.map(async id => {
      const git = id === 'gh' || id === 'glab';
      const label = git ? id : getProvider(id).label;
      const group = git ? 'tools' : 'agents';
      const command = git ? id : (providers[id].command ?? id);
      const path = await which(command, env);
      const custom = command !== id;
      let plan = null;
      if (!path && !custom) {
        plan = await localPlan(id, env);
      }
      const message = custom
        ? commandRepair(id)
        : missingCliMessage(label, ctx.config.cluster.nodeName);
      return {
        canInstall: Boolean(plan),
        id,
        installed: Boolean(path),
        message: path ? null : message,
        command: custom ? null : `vespiary install ${group} ${id}`,
      };
    })
  );
};

/**
 * Recheck the command and pending updates under the node lock.
 * @param {ModuleContext} ctx - Node
 * @param {Detector} detector - Provider cache
 * @param {NodeJS.ProcessEnv} env - Daemon environment
 * @param {{id:typeof tools[number],signal:AbortSignal,outcome:string}} attempt - Audited operation
 * @returns {Promise<{tools: Awaited<ReturnType<typeof inspect>>, outcome:
 * 'present' | 'success'}>}
 * The refreshed tool list and the outcome of the install attempt.
 */
const install = async (ctx, detector, env, attempt) => {
  const { id, signal } = attempt;
  const before = await inspect(ctx, env);
  const tool = before.find(entry => entry.id === id);
  if (tool?.installed) {
    return { tools: before, outcome: 'present' };
  }
  if (!tool?.command) {
    throw conflict(commandRepair(id));
  }
  const update = await getRequest(ctx.services, ctx.nodeId);
  if (update) {
    throw conflict('An update is pending on this node');
  }
  const supported = await canSupervise();
  if (!supported) {
    throw conflict(
      `This node cannot supervise dashboard installs. Run ${tool.command} manually on this node.`
    );
  }
  const plan = await localPlan(id, env);
  if (!plan) {
    throw conflict(`Install manually on this node with ${tool.command}`);
  }
  const status = await runInstaller(plan, env, signal);
  await stripHomeWrites(ctx);
  if (status !== 'success') {
    attempt.outcome = status;
    ctx.log.warn(
      redactDeep({ tool: id, outcome: status }),
      'CLI install failed'
    );
    throw unavailable(
      `Could not install ${id} (${status}). Run ${tool.command} manually on this node.`
    );
  }
  detector.invalidate(id === 'opencode' ? undefined : id);
  const after = await inspect(ctx, env);
  if (!after.some(entry => entry.id === id && entry.installed)) {
    throw unavailable(
      `Check the configured command for ${id} and the daemon's PATH.`
    );
  }
  return { tools: after, outcome: 'success' };
};

/**
 * Checks the configured command on the same host as the login terminal.
 *
 * @param {FastifyInstance} app - API
 * @param {ModuleContext} ctx - This node
 * @param {Detector} detector - Cached provider status
 * @param {NodeJS.ProcessEnv} env - CLI search path
 */
export const registerLoginTools = (app, ctx, detector, env = process.env) => {
  let installing = false;
  app.get('/login-tools', { preHandler: requireRead() }, async () => {
    const entries = await inspect(ctx, env);
    return { tools: entries };
  });

  app.post(
    '/login-tools/:id',
    { preHandler: requireAdmin() },
    async (request, reply) => {
      const { id } = validate(loginToolParams, request.params);

      /**
       * Record the outcome under the caller’s identity.
       * @param {string} outcome - Status without vendor output
       * @returns {Promise<void>}
       */
      const record = async outcome =>
        audit(ctx.services, request, {
          action: 'login-tool.install',
          target: `${ctx.nodeId}:${id}`,
          data: { node: ctx.nodeId, tool: id, outcome },
        });
      if (installing) {
        await record('busy');
        throw conflict('An installation is already running');
      }
      installing = true;
      const client = new AbortController();
      reply.raw.once('close', () => client.abort());
      const attempt = { id, signal: client.signal, outcome: 'failed' };
      try {
        await record('requested');
        const result = await withNodeLock(ctx.nodeId, () =>
          install(ctx, detector, env, attempt)
        );
        attempt.outcome = result.outcome;
        return { tools: result.tools };
      } finally {
        installing = false;
        await record(attempt.outcome);
      }
    }
  );
};
