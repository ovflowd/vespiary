import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { createDefaultModules } from '#src/modules.mjs';
import { startTestDaemon } from '#test/daemon.mjs';

/** @import { Module } from '#src/types.d.ts' */
/** @import { TestDaemon } from '#test/types.d.ts' */

/**
 * The routes that answer a caller without a token, session or socket, each
 * with why: anything else must refuse one. `/metrics` is open from this host
 * only, and these requests come from elsewhere. A new public route belongs
 * here only with a reason a reviewer agrees with.
 *
 * @type {Record<string, string>}
 */
const PUBLIC = {
  'GET /healthz': 'liveness probe',
  'GET /readyz': 'readiness probe, names no internals',
  'GET /': 'the dashboard shell, no data',
  'GET /ui/*': 'dashboard files, no data',
  'GET /vendor/*': 'dashboard libraries, no data',
  'GET /api/v1/auth/state': 'whether to show sign-in or setup',
  'POST /api/v1/auth/setup/check': 'checks a setup code, rate limited',
  'POST /api/v1/auth/invites/check': 'checks an invite code, rate limited',
  'POST /api/v1/auth/login/options': 'passkey sign-in challenge',
  'POST /api/v1/auth/login/verify': 'passkey sign-in, checks the assertion',
  'POST /api/v1/auth/logout': "ends the caller's own session, if any",
  'POST /api/v1/auth/register/options':
    'a passkey for a setup code, an invite or a signed-in admin',
  'POST /api/v1/auth/register/verify':
    'finishes a ceremony register/options started',
  'GET /.well-known/oauth-protected-resource':
    'OAuth metadata MCP clients discover before signing in',
  'GET /.well-known/oauth-protected-resource/mcp':
    'the same metadata at the path-specific location',
  'GET /.well-known/oauth-authorization-server':
    'OAuth server metadata MCP clients discover before signing in',
  'POST /oauth/register':
    'dynamic client registration: a client id only; tokens need an admin to consent',
  'GET /oauth/authorize': 'the consent page; approving needs a signed-in admin',
  'GET /mcp': 'answers 405: MCP takes POST only',
  'DELETE /mcp': 'answers 405: MCP takes POST only',
  'GET /api/docs':
    'redirects a caller without a session or token to sign in, no data; a token needs a read role',
};

/**
 * What a job's agent token reaches besides the public routes and its own
 * job's: the agent is the caller most exposed to prompt injection, so this
 * list stays short.
 *
 * @type {Record<string, string>}
 */
const AGENT = {
  'POST /mcp': "Vespiary's tools for the job",
  'POST /api/v1/requests': 'asks the orchestrator for something',
  'POST /api/v1/approvals': 'asks a person to approve a step',
  'POST /api/v1/security/gate/audit': "the gate hook's audit line",
  'POST /api/v1/git/sign': "signs the job's own commits",
};

/**
 * What an observer token reaches besides reading: it may not change
 * anything.
 *
 * @type {Record<string, string>}
 */
const OBSERVER = {
  'POST /mcp': 'read-only tools; the MCP server checks each tool',
  'POST /api/v1/security/gate/check':
    'asks what the gate would decide, changes nothing',
};

/**
 * The reads an observer and the orchestrator may make besides the public
 * routes: what the dashboard shows them. Every other read is an admin's and
 * must answer them 403: the audit log, tokens, secrets, passkeys, sessions
 * and invites, sign-ins in progress, chat pairing (the WhatsApp QR), runners,
 * node files and the orchestrator's pane. A new read goes here only when an
 * observer may see what it serves.
 */
const READS = new Set([
  'GET /api/docs/openapi.json',
  'GET /api/docs/redoc.standalone.js',
  'GET /api/docs/reference.mjs',
  'GET /api/v1/accounts',
  'GET /api/v1/accounts/:id',
  'GET /api/v1/accounts/:id/login',
  'GET /api/v1/approvals',
  'GET /api/v1/approvals/:ref',
  'GET /api/v1/board',
  'GET /api/v1/cluster/info',
  'GET /api/v1/cluster/status',
  'GET /api/v1/events/recent',
  'GET /api/v1/executor',
  'GET /api/v1/git',
  'GET /api/v1/git/accounts',
  'GET /api/v1/git/doctor',
  'GET /api/v1/git/mappings',
  'GET /api/v1/git/profiles',
  'GET /api/v1/integrations',
  'GET /api/v1/integrations/:id',
  'GET /api/v1/integrations/kinds',
  'GET /api/v1/janitor/report',
  'GET /api/v1/jobs',
  'GET /api/v1/jobs/:id',
  'GET /api/v1/jobs/:id/log',
  'GET /api/v1/jobs/:id/output',
  'GET /api/v1/jobs/:id/result',
  'GET /api/v1/jobs/:id/samples',
  'GET /api/v1/jobs/:id/usage',
  'GET /api/v1/messaging/brief',
  'GET /api/v1/messaging/channels',
  'GET /api/v1/messaging/channels/:id',
  'GET /api/v1/messaging/channels/:id/status',
  'GET /api/v1/messaging/platforms',
  'GET /api/v1/metrics/overview',
  'GET /api/v1/nodes',
  'GET /api/v1/nodes/:id',
  'GET /api/v1/nodes/:id/live',
  'GET /api/v1/nodes/:id/samples',
  'GET /api/v1/orchestrator/status',
  'GET /api/v1/orchestrators',
  'GET /api/v1/orchestrators/:id/status',
  'GET /api/v1/people',
  'GET /api/v1/people/:id',
  'GET /api/v1/projects',
  'GET /api/v1/projects/:id',
  'GET /api/v1/projects/:id/snapshot',
  'GET /api/v1/providers',
  'GET /api/v1/providers/:id',
  'GET /api/v1/providers/:id/models',
  'GET /api/v1/queue',
  'GET /api/v1/requests',
  'GET /api/v1/requests/:id',
  'GET /api/v1/security/gate',
  'GET /api/v1/security/signer',
  'GET /api/v1/settings',
  'GET /api/v1/settings/:section',
  'GET /api/v1/settings/schema',
  'GET /api/v1/sources/remotes',
  'GET /api/v1/sources/remotes/:id',
  'GET /api/v1/sources/writes',
  'GET /api/v1/status',
  'GET /api/v1/updates',
  'GET /api/v1/usage',
  'GET /api/v1/usage/limits',
  'GET /metrics',
  // Streams until the caller leaves, so it is not called; it serves the
  // same events as GET /api/v1/events/recent.
  'GET /api/v1/events',
]);

/**
 * Whether a route is one of the reads in `READS`.
 *
 * @param {string} key - The route, as `METHOD /pattern`
 * @returns {boolean} True when it is
 */
const isRead = key => READS.has(key);

/** Where a node token may go: the satellite API, and nothing else. */
const CLUSTER_API = '/api/v1/cluster/';

/**
 * Every module with its routes only: route mounting needs no started module,
 * and nothing here should run an orchestrator or a chat bot.
 *
 * @returns {Module[]} The modules
 */
const routesOnly = () =>
  createDefaultModules().map(module => ({
    name: module.name,
    ...(module.routes && { routes: module.routes.bind(module) }),
    ...(module.rootRoutes && { rootRoutes: module.rootRoutes.bind(module) }),
  }));

/**
 * A concrete path for a route pattern: every parameter gets a value that
 * names nothing.
 *
 * @param {string} url - The route pattern, such as `/api/v1/jobs/:id`
 * @returns {string} The path
 */
const concrete = url =>
  url.replaceAll(/:[A-Za-z]+/g, 'x0').replaceAll('*', 'x0');

/** @type {TestDaemon} */
let d;

/**
 * The last caller's host. Each case calls from a host of its own, so none
 * runs into the rate limit another case's calls used up.
 */
let host = 0;

before(async () => {
  d = await startTestDaemon({ modules: routesOnly() });
});

after(() => d.stop());

/**
 * Every route the daemon serves as `METHOD /pattern`, one per method, without
 * the HEAD and OPTIONS routes Fastify adds.
 *
 * @returns {string[]} The routes
 */
const routeKeys = () => {
  /** @type {Set<string>} */
  const keys = new Set();

  for (const { method, url } of d.daemon.server.routes) {
    for (const one of [method].flat()) {
      if (one !== 'HEAD' && one !== 'OPTIONS') {
        keys.add(`${one} ${url}`);
      }
    }
  }

  return [...keys];
};

/**
 * Calls every route once, from another host, and lists those that did not
 * refuse the caller.
 *
 * @param {Record<string, string>} headers - The caller's headers
 * @param {(key: string) => boolean} allowed - Whether the caller may reach a
 * route, given as `METHOD /pattern`; those are not called
 * @returns {Promise<{ reached: string[], count: number }>} The routes that
 * answered neither 401 nor 403, and how many were called
 */
const callEveryRoute = async (headers, allowed) => {
  const { app } = d.daemon.server;
  /** @type {string[]} */
  const reached = [];
  const remoteAddress = `203.0.113.${++host}`;
  let count = 0;

  for (const key of routeKeys()) {
    if (allowed(key)) {
      continue;
    }

    count += 1;
    const [method = '', url = ''] = key.split(' ');
    const body = method !== 'GET' && method !== 'DELETE';
    const response = await app.inject({
      method: /** @type {any} */ (method),
      url: concrete(url),
      remoteAddress,
      headers: body
        ? { ...headers, 'content-type': 'application/json' }
        : headers,
      ...(body ? { payload: {} } : {}),
    });

    if (response.statusCode !== 401 && response.statusCode !== 403) {
      reached.push(`${key} answered ${response.statusCode}`);
    }
  }

  return { reached, count };
};

/**
 * A bearer header for a new token of a role.
 *
 * @param {'agent' | 'runner' | 'observer' | 'orchestrator' | 'node'} role - The role
 * @param {string} [scope] - What the token is limited to
 * @returns {Promise<Record<string, string>>} The headers
 */
const bearer = async (role, scope) => {
  const { token } = await d.services.tokens.create({
    label: `authz-${role}`,
    role,
    ...(scope && { scope }),
  });

  return { authorization: `Bearer ${token}` };
};

/**
 * Whether a route is open to everyone or listed for a caller.
 *
 * @param {Record<string, string>} [extra] - The caller's own routes
 * @returns {(key: string) => boolean} The check
 */
const listed =
  (extra = {}) =>
  key =>
    Object.hasOwn(PUBLIC, key) || Object.hasOwn(extra, key);

describe('route authorization', () => {
  it('refuses an anonymous caller on every route that is not public', async () => {
    const { reached, count } = await callEveryRoute({}, listed());
    assert.ok(count > 100, `only ${count} routes were found`);
    assert.deepEqual(reached, [], 'routes an anonymous caller got through');
  });

  it("refuses an agent token everything but the agent routes and its own job's", async () => {
    const headers = await bearer('agent', 'job:another');
    const { reached } = await callEveryRoute(headers, listed(AGENT));
    assert.deepEqual(reached, [], "routes another job's agent got through");
  });

  it('lets a remote runner token reach MCP and nothing else', async () => {
    const headers = await bearer('runner', 'runner:pool');
    const { reached } = await callEveryRoute(
      headers,
      listed({ 'POST /mcp': 'its tools' })
    );
    assert.deepEqual(reached, [], 'routes a runner session got through');
  });

  it('lets an observer token read what it may and change nothing', async () => {
    const headers = await bearer('observer');
    const { reached, count } = await callEveryRoute(
      headers,
      key => isRead(key) || listed(OBSERVER)(key)
    );
    assert.ok(count > 70, `only ${count} routes were called`);
    assert.deepEqual(reached, [], 'routes an observer got through');
  });

  it("keeps the orchestrator's token out of an admin's reads", async () => {
    const headers = await bearer('orchestrator');
    // The orchestrator changes much of Vespiary, so only reads are called.
    const { reached, count } = await callEveryRoute(
      headers,
      key => !key.startsWith('GET ') || isRead(key) || listed()(key)
    );
    assert.ok(count > 20, `only ${count} reads were called`);
    assert.deepEqual(reached, [], "an admin's reads the orchestrator got");
  });

  it('keeps a node token to the satellite API', async () => {
    const headers = await bearer('node');
    const cluster = routeKeys().filter(key =>
      key.split(' ')[1]?.startsWith(CLUSTER_API)
    );
    assert.ok(cluster.length > 5, 'the satellite API was found');
    const { reached } = await callEveryRoute(
      headers,
      key => listed()(key) || cluster.includes(key)
    );
    assert.deepEqual(reached, [], 'routes a node token got through');
  });

  it('lists no allowed route that no longer exists', () => {
    const served = new Set(routeKeys());
    const stale = [
      ...Object.keys(PUBLIC),
      ...Object.keys(AGENT),
      ...Object.keys(OBSERVER),
      ...READS,
    ].filter(key => !served.has(key));
    assert.deepEqual(stale, []);
  });
});
