import { z } from 'zod';

import { quoted } from '#access/sensitive.mjs';
import { audit } from '#api/audit.mjs';
import { authOf } from '#api/auth/caller.mjs';
import {
  requireAdmin,
  requireRead,
  requireWholeRead,
} from '#api/auth/guard.mjs';
import { mountRoutes } from '#api/mount-routes.mjs';
import { validate } from '#api/validation.mjs';
import { nodeByRef } from '#cluster/node-ref.mjs';
import { getTunnelHub } from '#cluster/tunnel/hub.mjs';
import { MINUTE_MS } from '#core/constants.mjs';
import { conflict, unavailable } from '#core/errors.mjs';
import {
  readWithoutTerms,
  recordTerms,
  requireTerms,
} from '#integrations/terms.mjs';
import { namespace } from '#services/catalog/index.mjs';

import { installedContexts, searchCatalogue } from './catalogue.mjs';
import { CATALOGUE_TAGS } from './constants.mjs';
import { localModelName } from './models.mjs';
import { modelRequest, runtimeId } from './protocol.mjs';
import { modelManagerOf } from './registry.mjs';
import { LOCAL_RUNTIMES } from './runtimes.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { SensitiveAction } from '#access/sensitive.mjs' */
/** @import { NodeInfo } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/**
 * @import {
 *   FitNode,
 *   ModelPull,
 *   NodeHardware,
 *   NodeModels,
 * } from './types.d.ts'
 */

/** A node by id or name; every node that runs agents when left out. */
const nodeRef = z.string().min(1).max(100).optional();

export const catalogueQuery = z.strictObject({
  q: z.string().max(200).optional(),
  runtime: runtimeId.optional(),
  tag: z.enum(CATALOGUE_TAGS).optional(),
});

export const modelsQuery = z.strictObject({ node: nodeRef });

export const modelActionBody = modelRequest.extend({ node: nodeRef });

/** How long the primary waits for a node to start a pull or remove a model. */
const ACTION_TIMEOUT_MS = MINUTE_MS;

/**
 * What a node reported of its memory and GPUs in its host stats.
 *
 * @param {NodeInfo} node - The node
 * @returns {{ hardware: NodeHardware | null, platformArch: string, freeDiskBytes:number|null }} Its
 * hardware, null before it reported any, and its platform as runtimes list
 * them
 */
export const hardwareOf = node => {
  const stats = /** @type {Record<string, any>} */ (node.stats ?? {});
  const disk =
    stats.dataDisk ??
    (Array.isArray(stats.disks)
      ? stats.disks.find(row => row.mount === '/')
      : null);
  const ramBytes = Number(stats.memory?.total) || null;
  const arch = typeof stats.arch === 'string' ? stats.arch : null;
  const platformArch = `${node.platform ?? 'unknown'}-${arch ?? 'unknown'}`;
  const gpus = Array.isArray(stats.gpus)
    ? stats.gpus
        .filter(gpu => Number(gpu?.vramBytes) > 0)
        .map(gpu => ({
          model: String(gpu.model ?? 'GPU'),
          vramBytes: Number(gpu.vramBytes),
        }))
    : [];

  return {
    freeDiskBytes:
      Number.isFinite(disk?.size) && Number.isFinite(disk?.used)
        ? Math.max(0, disk.size - disk.used)
        : null,
    hardware: ramBytes
      ? { ramBytes, gpus, unified: platformArch === 'darwin-arm64' }
      : null,
    platformArch,
  };
};

/**
 * The nodes a model can be put on: those that run agents.
 *
 * @param {ModuleContext} ctx - The module context
 * @returns {Promise<NodeInfo[]>} The nodes
 */
const agentNodes = async ctx => {
  const nodes = await ctx.services.nodes.list();

  return nodes.filter(node => node.capabilities.includes('agents'));
};

/**
 * The catalogue entries a query asks for, with how each size fits each node
 * that runs agents.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {z.output<typeof catalogueQuery>} query - The search
 * @returns {ReturnType<typeof searchCatalogue>} The entries
 */
export const clusterCatalogue = async (ctx, query) => {
  const nodes = await agentNodes(ctx);
  /** @type {FitNode[]} */
  const fitNodes = nodes.map(node => ({
    id: node.id,
    name: node.name,
    ...hardwareOf(node),
  }));

  return searchCatalogue({ ...query, nodes: fitNodes });
};

/**
 * The node asked for, or every node that runs agents.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {string | undefined} ref - A node's id or name
 * @returns {Promise<NodeInfo[]>} The nodes
 */
const nodesFor = async (ctx, ref) => {
  if (!ref) {
    return agentNodes(ctx);
  }

  const node = await nodeByRef(ctx, ref);

  return [node];
};

/**
 * Asks a node about its models: this one directly, a satellite over its
 * tunnel. Members hold no tunnels to each other, so another member is asked
 * on that member.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {NodeInfo} node - The node
 * @param {{ op: 'models.list' | 'models.pull' | 'models.remove', params: Record<string, any> }}
 * call - The op and its parameters
 * @returns {Promise<any>} The node's answer
 */
const askNode = async (ctx, node, { op, params }) => {
  if (node.id === ctx.nodeId) {
    const manager = modelManagerOf(ctx);

    if (op === 'models.list') {
      return manager.list();
    }

    return op === 'models.pull'
      ? manager.pull(/** @type {any} */ (params))
      : manager.remove(/** @type {any} */ (params));
  }

  if (node.role !== 'satellite') {
    throw conflict(
      `${node.name} is a member of the cluster: manage its models from its own dashboard`
    );
  }

  const hub = getTunnelHub(ctx);

  if (!hub?.connected(node.id)) {
    throw unavailable(`${node.name} is offline: it has no tunnel to this node`);
  }

  const answer = await hub.call(node.id, op, params, {
    timeoutMs: op === 'models.list' ? undefined : ACTION_TIMEOUT_MS,
  });

  return answer;
};

/**
 * When each model last ran on each node, by `<nodeId> <runtime> <model>`.
 *
 * @param {ModuleContext} ctx - The module context
 * @returns {Promise<Map<string, number>>} The times
 */
const lastUsedTimes = async ctx => {
  const rows = await ctx.services.usage.lastUsed(Object.keys(LOCAL_RUNTIMES));
  /** @type {Map<string, number>} */
  const times = new Map();

  for (const row of rows) {
    const runtime =
      LOCAL_RUNTIMES[/** @type {keyof typeof LOCAL_RUNTIMES} */ (row.provider)];
    const key = `${row.nodeId} ${row.provider} ${localModelName(runtime, row.model)}`;

    times.set(key, Math.max(times.get(key) ?? 0, row.at));
  }

  return times;
};

/**
 * One node's models, its hardware and when each model last ran, or why it
 * could not be asked.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {NodeInfo} node - The node
 * @param {Map<string, number>} used - When models last ran
 * @returns {Promise<Record<string, unknown>>} The node's entry
 */
const nodeModels = async (ctx, node, used) => {
  const base = {
    node: { id: node.id, name: node.name, role: node.role },
    ...hardwareOf(node),
  };

  try {
    /** @type {NodeModels} */
    const answer = await askNode(ctx, node, { op: 'models.list', params: {} });

    const contexts = await installedContexts();
    return {
      ...base,
      error: null,
      pulls: answer.pulls,
      runtimes: answer.runtimes.map(entry => ({
        ...entry,
        models: entry.models.map(model => ({
          ...model,
          context: contexts.get(`${entry.runtime}/${model.name}`),
          lastUsedAt:
            used.get(`${node.id} ${entry.runtime} ${model.name}`) ?? null,
        })),
      })),
    };
  } catch (error) {
    return {
      ...base,
      error: /** @type {Error} */ (error).message,
      pulls: [],
      runtimes: [],
    };
  }
};

/** Keep only the caller identity while the background download runs. No token
 * starts one: its terms are accepted in person.
 * @param {ModuleContext} ctx - Daemon
 * @param {FastifyRequest} request - Authenticated caller
 * @returns {(pull:ModelPull)=>Promise<void>} Completion recorder */
const completion = (ctx, request) => {
  const { actor, personId, via } = authOf(request);
  return async pull => {
    const { model, runtime, state, startedAt } = pull;
    try {
      await ctx.services.audit.record({
        actor,
        actorPersonId: personId,
        via,
        action: 'models.finished',
        target: ctx.nodeId,
        data: { runtime, model, state, startedAt },
      });
    } catch (error) {
      ctx.log.warn({ error }, 'Failed to audit model download');
    }
  };
};

/**
 * Runs a pull or a removal on a node and audits it, a failed one included:
 * a node that did not answer in time may have acted already.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {FastifyRequest} request - The request
 * @param {'models.pull' | 'models.remove'} op - What to do
 * @returns {Promise<{ node: { id: string, name: string }, answer: any }>}
 * The node and its answer
 */
const modelAction = async (ctx, request, op) => {
  const body = validate(modelActionBody, request.body, 'body');
  const node = await nodeByRef(ctx, body.node ?? ctx.nodeId);
  const params = { runtime: body.runtime, model: body.model };

  /**
   * Audits the action.
   *
   * @param {Record<string, unknown>} [failure] - Why it failed
   * @returns {Promise<void>}
   */
  const audited = async failure => {
    await audit(ctx.services, request, {
      action: op,
      target: node.id,
      data: { ...params, ...failure },
    });
  };

  try {
    const local = op === 'models.pull' && node.id === ctx.nodeId;
    const answer = await askNode(ctx, node, {
      op,
      params: local
        ? { ...params, finished: completion(ctx, request) }
        : params,
    });

    await audited(
      op === 'models.pull' ? { startedAt: answer.startedAt } : undefined
    );

    return { node: { id: node.id, name: node.name }, answer };
  } catch (error) {
    await audited({ error: /** @type {Error} */ (error).message });

    throw error;
  }
};

/**
 * Fetching a model. It brings instructions of its own, like a skill, and
 * could then be the orchestrator.
 *
 * @param {ModuleContext} _ctx - The module context
 * @param {FastifyRequest} request - The request
 * @returns {SensitiveAction} The action
 */
const fetchesModel = (_ctx, request) => {
  const { model } = readWithoutTerms(modelActionBody, request);

  return { line: 'commands', sentence: `Download the model ${quoted(model)}` };
};

/**
 * Starts pulling a model on a node, once its terms were reviewed.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The node and the pull (202)
 */
const pullModel = async (ctx, request, reply) => {
  const receipt = await requireTerms(ctx.services, request, '/models/pull');
  const { node, answer: pull } = await modelAction(ctx, request, 'models.pull');

  await recordTerms(ctx.services, receipt, receipt.kind);
  reply.status(202);

  return { node, pull };
};

/**
 * Mounts the model browser's routes: the catalogue with what fits each node,
 * the models each node has with its pulls, and pulling and removing a model
 * on a node, admin only and audited.
 *
 * @param {FastifyInstance} app - The API's Fastify instance
 * @param {ModuleContext} ctx - The module context
 * @returns {void}
 */
export const registerModelRoutes = (app, ctx) => {
  app.get('/models/catalogue', { preHandler: requireRead() }, async request => {
    const query = validate(catalogueQuery, request.query, 'query');
    const catalogue = await clusterCatalogue(ctx, query);

    const state = await ctx.services.kv.get(namespace, 'catalog');
    if (state?.sources?.ollama === false) {
      catalogue.models = catalogue.models.filter(
        model => model.runtime !== 'ollama'
      );
    }
    return catalogue;
  });

  app.get('/models', { preHandler: requireWholeRead() }, async request => {
    const query = validate(modelsQuery, request.query, 'query');
    const nodes = await nodesFor(ctx, query.node);
    const used = await lastUsedTimes(ctx);
    const entries = [];

    for (const node of nodes) {
      const entry = await nodeModels(ctx, node, used);

      entries.push(entry);
    }

    return { nodes: entries };
  });

  mountRoutes(app, ctx, [
    {
      method: 'POST',
      url: '/models/pull',
      preHandler: requireAdmin(),
      sensitive: { lines: ['commands'], action: fetchesModel },
      handler: pullModel,
    },
  ]);

  app.post('/models/remove', { preHandler: requireAdmin() }, async request => {
    const { node, answer } = await modelAction(ctx, request, 'models.remove');

    return { node, ...answer };
  });
};
