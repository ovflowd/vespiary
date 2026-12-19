import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import Fastify from 'fastify';

import { loadBootstrapConfig } from '#config/bootstrap.mjs';
import { createClock } from '#core/clock.mjs';
import { createEventBus } from '#core/events.mjs';
import { createLogger } from '#core/logger.mjs';
import { createPaths } from '#core/paths.mjs';
import { createSecrets } from '#core/secrets.mjs';
import { buildMcpServer, toolsFor } from '#mcp/server.mjs';
import { Coordinator } from '#orchestrator/coordinator.mjs';
import { identityOf } from '#orchestrator/instances.mjs';
import { createServices } from '#services/index.mjs';
import { openStore } from '#store/index.mjs';
import { migrate } from '#store/migrate.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Store} from '#store/types.d.ts' */

/** @typedef {{id:string,attempt:()=>Promise<boolean>}} Predecessor */

const required = ['list_requests', 'set_status'];
const extended = ['reply', 'queue_enqueue', 'ack_jobs', 'job_result'];

/**
 * No reference to the running daemon enters this context.
 * @param {string} home - Disposable state directory
 * @param {Store} store - Private SQLite store
 * @returns {Promise<ModuleContext>} Private services
 */
async function context(home, store) {
  const config = await loadBootstrapConfig({ env: { VESPIARY_HOME: home } });
  const deps = {
    store,
    clock: createClock(),
    paths: createPaths(home),
    nodeId: 'n_conform',
    secrets: createSecrets(randomBytes(32)),
    events: createEventBus(),
    log: createLogger({ level: 'silent' }),
  };
  const services = createServices(deps);
  return {
    ...deps,
    services,
    config,
    /** This private store has a single node. */
    isLeader: () => true,
    /** There is no election in the fixture. */
    verifyLeader: async () => true,
    /** Use the initial epoch. */
    leaderEpoch: () => 1,
    /** There is no REST listener. */
    url: () => null,
  };
}

/**
 * Seed a finished job and one request for the offline client.
 * @param {ModuleContext} ctx - Isolated context
 * @param {string} id - Receiving orchestrator
 * @param {Predecessor} previous - First provider in the chain
 */
async function seed({ services, paths, nodeId, clock, log }, id, previous) {
  await services.projects.create({
    name: 'demo',
    sourceKind: 'path',
    source: paths.home,
  });
  const request = await services.requests.post({
    source: 'cli',
    fromLabel: 'fixture',
    text: 'ping',
  });
  const job = await services.queue.enqueue(
    { project: 'demo', title: 'example', prompt: 'example' },
    { by: 'fixture' }
  );
  const lease = await services.queue.lease({ nodeId });
  if (!lease) {
    throw new Error('fixture lease failed');
  }
  await services.queue.markRunning(job.id, lease.leaseToken, { pid: 1 });
  await services.queue.complete(job.id, lease.leaseToken, {
    resultSummary: 'done',
  });
  const coordinator = new Coordinator({ services, clock, log });
  let healthy = true;
  coordinator.join({
    id: previous.id,
    /** Report simulated member availability. */
    health: async () => ({ eligible: true, healthy, limited: null }),
  });
  coordinator.join({
    id,
    /** Report simulated member availability. */
    health: async () => ({ eligible: true, healthy: true, limited: null }),
  });
  const first = await coordinator.assign('request', request.id, {
    preferred: previous.id,
  });
  healthy = await previous.attempt();
  const second = await coordinator.assign('request', request.id);
  if (first !== previous.id || second !== id) {
    throw new Error('failover failed');
  }

  return JSON.stringify({ request: request.id, job: job.id });
}

/**
 * @param {ModuleContext} ctx - Private services
 * @param {boolean} live - Expose just the two acceptance tools
 * @param {Set<string>} calls - Successful tool effects
 */
function endpoint(ctx, live, calls) {
  const app = Fastify({ forceCloseConnections: true });
  const allowed = new Set(live ? required : [...required, ...extended]);
  app.post('/mcp', async (request, reply) => {
    const token = await ctx.services.tokens.verify(
      request.headers.authorization?.match(/^Bearer (.+)$/i)?.[1] ?? ''
    );
    if (token?.role !== 'orchestrator') {
      return reply.code(401).send();
    }
    const server = buildMcpServer(
      ctx,
      {
        role: token.role,
        actor: `token:${token.label}`,
        scope: token.scope,
        via: 'token',
        tokenId: token.id,
      },
      null,
      {
        allowed,
        /** Record successful calls without retaining arguments.
         * @param name - Tool name
         * @param args - Validated input */
        success(name, args) {
          if (name !== 'set_status' || args.text === 'conformance ok') {
            calls.add(name);
          }
        },
      }
    );
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    reply.hijack();
    try {
      await transport.handleRequest(request.raw, reply.raw, request.body);
    } finally {
      await server.close();
    }
  });
  return app;
}

/**
 * @param {string} home - Disposable directory
 * @param {string} provider - Provider under test
 * @param {boolean} live - Use only the acceptance tools
 * @param {Predecessor} [previous] - Initial provider in offline mode
 */
export async function privateOrchestrator(home, provider, live, previous) {
  const store = openStore({ driver: 'sqlite', path: join(home, 'conform.db') });
  const cleanup = new AsyncDisposableStack();
  cleanup.defer(() => store.close());
  try {
    await migrate(store);
    const calls = new Set();
    const ctx = await context(home, store);
    const identity = identityOf(`conform-${provider}`, ctx.paths);
    const { scope } = identity;
    const { token } = await ctx.services.tokens.create({
      role: 'orchestrator',
      scope,
      label: scope,
    });
    let fixture = '';
    if (!live && previous) {
      fixture = await seed(ctx, identity.id, previous);
    }
    const tools = toolsFor('orchestrator');
    if (tools.some(t => ['admin', 'operate', 'observe'].includes(t.access))) {
      throw new Error('excess access');
    }
    const app = endpoint(ctx, live, calls);
    cleanup.defer(() => app.close());
    const base = await app.listen({ host: '127.0.0.1', port: 0 });
    return {
      identity,
      fixture,
      calls,
      mcp: {
        url: `${base}/mcp`,
        token,
      },
      /** Close the listener before dropping the store. */
      [Symbol.asyncDispose]: () => cleanup.disposeAsync(),
    };
  } catch (error) {
    await cleanup.disposeAsync();
    throw error;
  }
}
