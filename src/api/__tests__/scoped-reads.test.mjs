import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { poolReading } from '#cluster/pool-reading.mjs';
import { saveLane } from '#git/queue/state.mjs';
import { OUTBOX_NAMESPACE } from '#messaging/constants.mjs';
import { notifyMentions } from '#messaging/mentions.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { issueProvider } from '#test/issue-provider.mjs';
import { FAKE_PRIVATE_KEY } from '#test/remote.mjs';
import { routeModules } from '#test/route-modules.mjs';

import { testSession } from '../auth/__tests__/session-case.mjs';
import { EVENT_SCOPE_RECHECK_MS } from '../constants.mjs';
import { continuation } from '../continuation.mjs';
import { OPERATIONS } from '../openapi/operations/index.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { Operation } from '../openapi/types.d.ts' */

/**
 * The reads that name no job or project, each with why, so a person limited
 * to some projects reads them as anyone else does. Every other read says in
 * its operation whether it is `scoped` to the person's projects or `whole`
 * and refused to them; a new read must be one of the three.
 *
 * @type {Record<string, string>}
 */
const GLOBAL = {
  'GET /api/v1/notifications/push': 'their own browsers',
  'POST /api/v1/notifications/push': 'their own browsers',
  'POST /api/v1/notifications/push/check': 'their own browsers',
  'POST /api/v1/notifications/push/:id/test': 'their own browsers',
  'DELETE /api/v1/notifications/push/:id': 'their own browsers',
  'GET /api/v1/auth/profile/git': 'their own Git accounts',
  'POST /api/v1/auth/profile/git/accounts': 'their own Git accounts',
  'PATCH /api/v1/auth/profile/git/accounts/:id': 'their own Git accounts',
  'DELETE /api/v1/auth/profile/git/accounts/:id': 'their own Git accounts',
  'POST /api/v1/auth/profile/git/accounts/:id/test': 'their own Git accounts',
  'POST /api/v1/auth/profile/git/device': 'their own Git accounts',
  'POST /api/v1/auth/profile/git/device/:id/poll': 'their own Git accounts',
  'GET /api/v1/auth/profile/git/device/:id/qr': 'their own Git accounts',
  'DELETE /api/v1/auth/profile/git/device/:id': 'their own Git accounts',
  'POST /api/v1/auth/profile/git/profiles': 'their own Git accounts',
  'PATCH /api/v1/auth/profile/git/profiles/:id': 'their own Git accounts',
  'DELETE /api/v1/auth/profile/git/profiles/:id': 'their own Git accounts',
  'GET /api/v1/auth/profile/git/links': 'their own Git accounts',
  'POST /api/v1/auth/profile/git/links': 'their own Git accounts',
  'POST /api/v1/auth/profile/git/links/finish': 'their own Git accounts',
  'DELETE /api/v1/auth/profile/git/links/:id': 'their own Git accounts',
  'POST /api/v1/integrations/terms/challenge': 'the terms of a service',
  'GET /api/docs': 'the API reference',
  'GET /api/docs/openapi.json': 'the API reference',
  'GET /api/docs/redoc.standalone.js': 'the API reference',
  'GET /api/docs/reference.mjs': 'the API reference',
  'GET /api/v1/accounts': 'provider accounts, which belong to no project',
  'GET /api/v1/accounts/:id': 'a provider account',
  'GET /api/v1/accounts/:id/login': "a provider account's sign-in",
  'GET /api/v1/cluster/info': 'this node',
  'GET /api/v1/cluster/status': 'the nodes and how busy each is',
  'GET /api/v1/git/doctor': 'checks of git accounts and keys',
  'GET /api/v1/git/profiles': 'signing profiles',
  'GET /api/v1/integrations/kinds': 'the kinds an integration can be',
  'GET /api/v1/messaging/channels': 'chat channels',
  'GET /api/v1/messaging/channels/:id': 'a chat channel',
  'GET /api/v1/messaging/channels/:id/status': "a chat channel's connection",
  'GET /api/v1/messaging/platforms': 'the chat platforms',
  'GET /api/v1/models/catalogue': 'the local model catalogue',
  'GET /api/v1/nodes': 'the nodes and how busy each is',
  'GET /api/v1/nodes/:id': 'a node',
  'GET /api/v1/nodes/:id/limits': "a node's limits",
  'GET /api/v1/nodes/:id/live': "a node's health",
  'GET /api/v1/nodes/:id/samples': "a node's load",
  'GET /api/v1/login-tools': 'the sign-in CLIs',
  'GET /api/v1/providers': 'the agent CLIs',
  'GET /api/v1/providers/:id': 'an agent CLI',
  'GET /api/v1/providers/:id/acp': "an agent CLI's adapter switch",
  'GET /api/v1/providers/:id/models': "an agent CLI's models",
  'DELETE /mcp': 'ends an MCP session without reading data',
  'GET /api/v1/security/gate': "the gate's rules",
  'POST /api/v1/security/gate/check':
    'what the gate would decide on a command, which names no job',
  'GET /api/v1/security/signer': 'the commit signer',
  'GET /api/v1/settings': 'the settings',
  'GET /api/v1/settings/:section': 'a settings section',
  'GET /api/v1/settings/schema': 'the settings schema',
  'GET /api/v1/updates': 'versions of Vespiary and the agent CLIs',
  'GET /api/v1/updates/releases/:component': 'public upstream release notes',
  'GET /api/v1/usage/limits': "accounts' usage windows",
  'GET /api/v1/live':
    'an empty answer; live.test.mjs checks that each stream on the socket is scoped as its route',
};

/** The reads that stream until the caller leaves; checked on their own. */
const STREAMS = new Set(['GET /api/v1/events']);

/** What every out-of-scope fixture is named after, so a leak is found. */
const SECRET = 'bravo';

/** @type {TestDaemon} */
let d;

/** The last caller's host, one per request so no rate limit is shared. */
let host = 0;

/**
 * The fixtures: a project each person may read and one only some may, each
 * with a job, an approval, usage and a request; a job of the first whose
 * parent is of the other; and a file project of the other with a gate
 * approval and a write back.
 */
const ids = {
  alpha: '',
  bravo: '',
  alphaJob: '',
  bravoJob: '',
  childJob: '',
  alphaApproval: '',
  bravoApproval: '',
  bravoApprovalId: '',
  gateApprovalId: '',
  looseApprovalId: '',
  gateApproval: '',
  looseApproval: '',
  ownRequest: '',
  otherRequest: '',
  filesProject: '',
  write: '',
  moving: '',
};

/** @type {Record<string, Record<string, string>>} */
const sessions = {};

/**
 * The headers of a dashboard session of a new person.
 *
 * @param {string} name - The person's name
 * @param {any} person - Their roles and permissions
 * @returns {Promise<{ id: string, headers: Record<string, string> }>} The
 * person's id and the session's headers
 */
const sessionOf = async (name, person) => {
  const created = await d.services.people.create({ name, ...person });
  const { headers: signed } = await testSession(d.services, {
    credentialId: `cred-${name}`,
    personId: created.id,
    userLabel: `${name}'s laptop`,
  });

  return {
    id: created.id,
    headers: signed,
  };
};

/**
 * What a read that is not a GET sends: an MCP call that lists the queue, or
 * a command for the gate to judge.
 *
 * @type {Record<string, unknown>}
 */
const BODIES = {
  'POST /mcp': {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'queue_list', arguments: {} },
  },
  'POST /api/v1/security/gate/check': { command: 'ls' },
};

/**
 * Sends a request as a session: a GET from a host of its own, anything else
 * from this host, with the page's own origin, as the dashboard would.
 *
 * @param {Record<string, string>} headers - The session's headers
 * @param {string} url - The path
 * @param {{ method?: 'GET' | 'POST' | 'DELETE', body?: unknown }} [options]
 * - The method and the JSON body
 * @returns {Promise<{ status: number, text: string, body: any }>} The answer
 */
const get = async (headers, url, options = {}) => {
  const method = options.method ?? 'GET';
  const changes = method !== 'GET';
  const response = await d.daemon.server.app.inject({
    method,
    url,
    headers: {
      ...headers,
      ...(changes && {
        host: 'localhost',
        origin: 'http://localhost',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-11-25',
      }),
    },
    ...(options.body !== undefined && {
      payload: JSON.stringify(options.body),
    }),
    remoteAddress: changes ? '127.0.0.1' : `198.51.100.${(++host % 250) + 1}`,
  });
  const text = response.body;
  const json = (response.headers['content-type'] ?? '')
    .toString()
    .includes('json');

  return {
    status: response.statusCode,
    text,
    body: json && text ? JSON.parse(text) : text,
  };
};

before(async () => {
  d = await startTestDaemon({
    modules: routeModules(),
  });

  for (const name of ['alpha', SECRET]) {
    const project = await d.services.projects.create({
      name,
      sourceKind: 'path',
      source: `/srv/${name}`,
    });
    const job = await d.services.queue.enqueue(
      { project: name, title: `${name} job title`, prompt: 'p' },
      { by: 'cli' }
    );
    const approval = await d.services.approvals.create({
      kind: 'test',
      summary: `${name} approval summary`,
      requestedBy: 'agent',
      jobId: job.id,
    });
    await d.services.usage.record({
      jobId: job.id,
      provider: 'claude',
      role: 'swarm',
      inputTokens: name === 'alpha' ? 10 : 1000,
      costUsd: name === 'alpha' ? 1 : 100,
    });
    const key = name === 'alpha' ? 'alpha' : 'bravo';
    ids[key] = project.id;
    ids[`${key}Job`] = job.id;
    ids[`${key}Approval`] = approval.ref;
    if (key === 'bravo') {
      ids.bravoApprovalId = approval.id;
    }
  }

  const child = await d.services.queue.enqueue(
    {
      project: 'alpha',
      title: 'alpha follow-up',
      prompt: 'p',
      parentId: ids.bravoJob,
    },
    { by: 'cli' }
  );
  ids.childJob = child.id;
  const remote = await d.services.fileRemotes.create({
    name: 'files',
    kind: 'sftp',
    host: 'files.example',
    user: 'deploy',
    privateKey: FAKE_PRIVATE_KEY,
  });
  const files = await d.services.projects.create({
    name: `${SECRET}-site`,
    sourceKind: 'sftp',
    remote: 'files',
    source: 'www',
  });
  ids.filesProject = files.id;
  const gate = await d.services.approvals.create({
    kind: 'gate',
    summary: `rm -rf /srv/${SECRET}`,
    requestedBy: 'token:agent',
    jobId: ids.bravoJob,
  });
  ids.gateApproval = gate.ref;
  ids.gateApprovalId = gate.id;
  const write = await d.services.sourceWrites.create({
    projectId: files.id,
    remoteId: remote.id,
    jobId: ids.bravoJob,
    nodeId: d.daemon.ctx.nodeId,
    approvalId: gate.id,
    baseCommit: 'a'.repeat(40),
    headCommit: 'b'.repeat(40),
    target: { host: 'files.example', root: `/srv/${SECRET}` },
    changes: [{ path: `${SECRET}.html`, action: 'modify' }],
    skipped: [],
  });
  ids.write = write.id;
  await d.services.eventsLog.append('orchestrator.state', {
    data: {
      state: 'failed',
      orchestratorId: 'main',
      error: `${SECRET} would not build`,
      reason: `stopped over ${SECRET}`,
    },
  });

  const loose = await d.services.approvals.create({
    kind: 'test',
    summary: `${SECRET} approval of no job`,
    requestedBy: 'orchestrator',
  });
  ids.looseApproval = loose.ref;
  ids.looseApprovalId = loose.id;
  await d.services.usage.record({
    provider: 'claude',
    role: 'orchestrator',
    inputTokens: 5000,
    costUsd: 500,
  });
  await d.services.board.set(`${SECRET} is on the board`, { by: 'test' });

  const scoped = await sessionOf('Sam', {
    roles: ['member'],
    permissions: {
      actions: ['ask', 'request', 'queue', 'approve'],
      projects: ['alpha'],
    },
  });
  const member = await sessionOf('Max', { roles: ['member'] });
  const moving = await sessionOf('Kim', {
    roles: ['member'],
    permissions: { actions: ['ask'], projects: ['alpha'] },
  });
  const owner = await sessionOf('Olga', { roles: ['owner'] });
  sessions.scoped = scoped.headers;
  sessions.member = member.headers;
  sessions.owner = owner.headers;
  sessions.moving = moving.headers;
  ids.moving = moving.id;

  const own = await d.services.requests.post({
    text: 'alpha own request',
    source: 'web',
    fromLabel: 'passkey:Sam',
    personId: scoped.id,
  });
  const other = await d.services.requests.post({
    text: `${SECRET} request of someone else`,
    source: 'web',
    fromLabel: 'passkey:Max',
    personId: member.id,
  });
  ids.ownRequest = own.id;
  ids.otherRequest = other.id;
});

after(() => d.stop());

/**
 * Every route the daemon serves, as `METHOD /pattern`.
 *
 * @returns {Set<string>} The routes
 */
const served = () =>
  new Set(
    d.daemon.server.routes.flatMap(({ method, url }) =>
      [method].flat().map(one => `${one} ${url}`)
    )
  );

/**
 * What an observer, and so anyone signed in, may call besides a person
 * action: what the API reference documents with the `observer` role, and the
 * daemon serves. Besides the GETs, that is MCP and the gate's dry run.
 *
 * @returns {Operation[]} The operations
 */
const reads = () => {
  const routes = served();

  return OPERATIONS.filter(
    op =>
      op.method !== 'OPTIONS' &&
      op.roles.includes('observer') &&
      routes.has(`${op.method} ${op.path}`)
  );
};

/**
 * A concrete path for a read: an out-of-scope id where the route names a
 * job, project, approval or request, `x0` elsewhere.
 *
 * @param {string} path - The route pattern
 * @param {'alpha' | 'bravo'} which - Whose fixtures to name
 * @returns {string} The path
 */
const pathFor = (path, which) => {
  const ofAlpha = which === 'alpha';
  const named = [
    ['/jobs/:id', ofAlpha ? ids.alphaJob : ids.bravoJob],
    ['/projects/:id', ofAlpha ? ids.alpha : ids.bravo],
    ['/approvals/:ref', ofAlpha ? ids.alphaApproval : ids.bravoApproval],
    ['/requests/:id', ofAlpha ? ids.ownRequest : ids.otherRequest],
    ['/writes/:id', ofAlpha ? 'x0' : ids.write],
  ];
  let concrete = path;

  for (const [pattern, id] of named) {
    concrete = concrete.replace(
      /** @type {string} */ (pattern),
      /** @type {string} */ (pattern).replace(/:\w+$/, String(id))
    );
  }

  return concrete.replaceAll(/:\w+/g, 'x0');
};

/**
 * What of the out-of-scope fixtures an answer mentions, besides what the
 * caller named itself: a 404 may say which id it did not find.
 *
 * @param {string} text - The answer
 * @param {string} [asked] - The path the caller asked for
 * @returns {string[]} The fixtures it names
 */
const leaks = (text, asked = '') => {
  const secrets = [
    SECRET,
    ids.bravo,
    ids.bravoJob,
    ids.bravoApprovalId,
    ids.gateApprovalId,
    ids.looseApprovalId,
    ids.otherRequest,
    ids.filesProject,
    ids.write,
  ];

  // A four-character ref can occur inside a timestamp or the Redoc bundle.
  const refs = [ids.bravoApproval, ids.gateApproval, ids.looseApproval];
  return [
    ...secrets.filter(
      secret => text.includes(secret) && !asked.includes(secret)
    ),
    ...refs.filter(ref => {
      const token = new RegExp(`\\b${RegExp.escape(ref)}\\b`);
      return token.test(text) && !token.test(asked);
    }),
  ];
};

/**
 * Whether a path names an out-of-scope fixture.
 *
 * @param {string} path - The route pattern
 * @returns {boolean} True for a job, project, approval, request or write route
 */
const namesOne = path =>
  /\/(jobs|projects|requests|writes)\/:id|\/approvals\/:ref/.test(path);

describe('reads of a person limited to some projects', () => {
  it('hides cross-project parents on model changes', async () => {
    const result = await get(
      sessions.scoped,
      `/api/v1/jobs/${ids.childJob}/model`,
      { method: 'POST', body: { provider: 'codex', model: 'test' } }
    );
    assert.equal(result.status, 200);
    assert.equal(result.body.parentId, null);
  });

  it('detects approval refs embedded in URLs and messages', () => {
    const ref = ids.bravoApproval;
    assert.deepEqual(
      leaks(JSON.stringify({ url: `/approvals/${ref}?view=1` })),
      [ref]
    );
    assert.deepEqual(leaks(`Denied approval ${ref}.`), [ref]);
    assert.deepEqual(leaks(`prefix${ref}suffix`), []);
  });

  it('gives every read a decision: scoped, refused, or naming no project', () => {
    const undecided = reads()
      .map(op => `${op.method} ${op.path}`)
      .filter(key => {
        const op = OPERATIONS.find(
          item => `${item.method} ${item.path}` === key
        );

        return !op?.projects && !Object.hasOwn(GLOBAL, key);
      });
    assert.deepEqual(undecided, []);
    const stale = Object.keys(GLOBAL).filter(key => !served().has(key));
    assert.deepEqual(stale, []);
  });

  it('never names a project, job, approval or request out of their scope', async () => {
    const reached = [];

    for (const op of reads()) {
      const key = `${op.method} ${op.path}`;

      // The API reference is static, and can contain a short ref by chance.
      if (STREAMS.has(key) || GLOBAL[key] === 'the API reference') {
        continue;
      }

      const path = pathFor(op.path, 'bravo');
      const answer = await get(sessions.scoped, path, {
        method: /** @type {'GET' | 'POST' | 'DELETE'} */ (op.method),
        body: BODIES[key],
      });
      const named = leaks(answer.text, path);

      if (named.length > 0) {
        reached.push(`${key} answered ${answer.status} naming ${named}`);
      }

      if (op.projects === 'whole' && answer.status !== 403) {
        reached.push(`${key} answered ${answer.status}, not 403`);
      }

      if (op.projects === 'scoped' && namesOne(op.path)) {
        if (answer.status !== 404) {
          reached.push(`${key} answered ${answer.status}, not 404`);
        }
      }
    }

    assert.ok(reached.length === 0, reached.join('\n'));
  });

  it("reads their own project's jobs, approvals, usage and requests", async () => {
    const failed = [];

    for (const op of reads()) {
      if (op.projects !== 'scoped' || !namesOne(op.path)) {
        continue;
      }

      const answer = await get(sessions.scoped, pathFor(op.path, 'alpha'));

      // A job file, result or commit the test never wrote is missing either
      // way, and only a file project has a snapshot and writes back.
      if (
        answer.status !== 200 &&
        !/output|log|result|changes|diff|snapshot|writes/.test(op.path)
      ) {
        failed.push(`${op.path} answered ${answer.status}`);
      }
    }

    assert.deepEqual(failed, []);
    const jobs = await get(sessions.scoped, '/api/v1/jobs');
    assert.deepEqual(
      jobs.body.jobs.map((/** @type {any} */ job) => job.id).toSorted(),
      [ids.alphaJob, ids.childJob].toSorted()
    );
    assert.equal(jobs.body.total, 2);
    const queue = await get(sessions.scoped, '/api/v1/queue');
    assert.deepEqual(
      queue.body.jobs.map((/** @type {any} */ job) => [job.id, job.position]),
      [
        [ids.alphaJob, 1],
        [ids.childJob, 2],
      ]
    );
    const child = await get(sessions.scoped, `/api/v1/jobs/${ids.childJob}`);
    assert.equal(child.body.parentId, null, 'its parent is of the other');
    const inbox = await get(sessions.scoped, '/api/v1/notifications');
    assert.equal(inbox.body.count, 1);
    assert.deepEqual(
      inbox.body.items.map((/** @type {any} */ row) => row.kind).toSorted(),
      ['approval']
    );
    const approvals = await get(sessions.scoped, '/api/v1/approvals');
    assert.deepEqual(
      approvals.body.approvals.map((/** @type {any} */ item) => item.ref),
      [ids.alphaApproval]
    );
    const [first] = approvals.body.approvals;
    const rest = await get(
      sessions.scoped,
      `/api/v1/approvals?fromExpiry=${first.expiresAt}&before=${first.id}&jobId=${first.jobId}`
    );
    assert.deepEqual(rest.body.approvals, []);
    const approvalSearch = await get(
      sessions.scoped,
      '/api/v1/approvals?q=approval%20summary&state=pending&limit=5'
    );
    assert.deepEqual(
      approvalSearch.body.approvals.map((/** @type {any} */ item) => item.ref),
      [ids.alphaApproval],
      'a search stays in their projects'
    );
    const requests = await get(sessions.scoped, '/api/v1/requests');
    assert.equal(requests.body.total, 1);
    const pastEnd = await get(
      sessions.scoped,
      '/api/v1/requests?offset=1&limit=1'
    );
    assert.deepEqual(pastEnd.body, {
      requests: [],
      total: 1,
      groups: { waiting: 1, agent: 1, human: 0, answered: 0, closed: 0 },
    });
    assert.deepEqual(
      requests.body.requests.map((/** @type {any} */ item) => item.id),
      [ids.ownRequest]
    );
    const usage = await get(sessions.scoped, '/api/v1/usage?by=job');
    assert.deepEqual(
      usage.body.rows.map((/** @type {any} */ row) => row.key),
      [ids.alphaJob]
    );
    assert.equal(usage.body.totals.costUsd, 1);
    const status = await get(sessions.scoped, '/api/v1/status');
    assert.equal(status.body.jobs.queued, 2);
    assert.equal(status.body.orchestrator.state, 'failed');
    assert.equal(status.body.orchestrator.error, undefined);
    assert.equal(status.body.orchestrators[0]?.error, null);
    assert.equal(status.body.approvals.pending, 1);
    assert.equal(status.body.requests.open, 1);
    assert.equal(status.body.usage.today.costUsd, 1);
    const overview = await get(sessions.scoped, '/api/v1/metrics/overview');
    assert.equal(overview.body.jobs.queued, 2);
    assert.equal(overview.body.approvalsPending, 1);
    const projects = await get(sessions.scoped, '/api/v1/projects');
    assert.deepEqual(
      projects.body.projects.map((/** @type {any} */ item) => item.name),
      ['alpha']
    );
    const filtered = await get(
      sessions.scoped,
      `/api/v1/jobs?project=${SECRET}`
    );
    assert.equal(filtered.status, 404);
    assert.equal(filtered.body.error.code, 'E_NOT_FOUND');
    for (const path of ['/api/v1/jobs', '/api/v1/queue']) {
      const searched = await get(sessions.scoped, `${path}?q=job+title`);
      assert.deepEqual(
        searched.body.jobs.map((/** @type {any} */ job) => job.id),
        [ids.alphaJob],
        `${path} searches only the person's projects`
      );
    }
  });

  it('lists only the alerts about their projects, and dismisses none', async () => {
    for (const id of [ids.alphaJob, ids.bravoJob]) {
      await d.services.eventsLog.append('alert', {
        subject: { kind: 'job', id },
        data: { level: 'error', kind: 'job', text: 'scoped alert' },
      });
    }
    const page = await get(
      sessions.scoped,
      '/api/v1/events/recent?alerts=open'
    );
    const shown = page.body.events.filter(
      (/** @type {any} */ e) => e.data.text === 'scoped alert'
    );
    assert.deepEqual(
      shown.map((/** @type {any} */ e) => e.subject.id),
      [ids.alphaJob]
    );
    assert.deepEqual(leaks(page.text), []);
    const response = await d.httpFetch('/api/v1/alerts/dismiss', {
      method: 'POST',
      headers: { ...sessions.scoped, 'content-type': 'application/json' },
      body: JSON.stringify({ ids: [shown[0].id] }),
    });
    assert.equal(response.status, 403);
    await response.body?.cancel();
  });

  it('hears only of the events about their projects', async () => {
    const recent = await get(
      sessions.scoped,
      '/api/v1/events/recent?limit=100'
    );
    const subjects = recent.body.events.map(
      (/** @type {any} */ event) => event.subject?.id
    );
    assert.ok(subjects.includes(ids.alphaJob), 'its job is in the feed');
    assert.deepEqual(leaks(recent.text), []);

    const marker = await d.services.eventsLog.maxId();
    const response = await d.httpFetch(`/api/v1/events?since=${marker}`, {
      headers: sessions.scoped,
    });
    assert.equal(response.status, 200);
    const late = await d.services.queue.enqueue(
      { project: SECRET, title: `${SECRET} late job`, prompt: 'p' },
      { by: 'cli' }
    );
    await d.services.eventsLog.append('alert', {
      data: { level: 'warn', kind: 'test', text: `${SECRET} alert` },
    });
    const mine = await d.services.queue.enqueue(
      { project: 'alpha', title: 'alpha late job', prompt: 'p' },
      { by: 'cli' }
    );
    const reader = /** @type {ReadableStream<Uint8Array>} */ (response.body)
      .pipeThrough(
        /** @type {TransformStream<Uint8Array, string>} */ (
          new TextDecoderStream()
        )
      )
      .getReader();
    let text = '';

    while (!text.includes(mine.id)) {
      const { value, done } = await reader.read();

      if (done) {
        break;
      }

      text += value;
    }

    await reader.cancel();
    assert.match(text, /alpha late job/);
    assert.ok(!text.includes(late.id), 'the other job is not streamed');
    assert.ok(!text.includes(SECRET), 'nor the alert');
    await d.services.queue.cancel(late.id, { by: 'cli' });
    await d.services.queue.cancel(mine.id, { by: 'cli' });

    await d.services.jobs.remove({ ids: [late.id, mine.id] }, { by: 'cli' });
    const recentDeleted = await get(
      sessions.scoped,
      '/api/v1/events/recent?limit=10&types=job.updated'
    );
    const [deleted] = recentDeleted.body.events;
    assert.deepEqual(deleted?.data.jobIds, [mine.id], 'hears of its own');
    assert.equal(deleted?.data.deleted, 1);
    const earlier = await get(
      sessions.scoped,
      `/api/v1/events/recent?before=${deleted.id}&limit=10`
    );
    assert.ok(earlier.body.events.length);
    assert.ok(
      earlier.body.events.every(
        (/** @type {any} */ item) => item.id < deleted.id
      )
    );
    assert.deepEqual(leaks(earlier.text), []);
    assert.deepEqual(leaks(recentDeleted.text), []);
  });

  it('hears of the merge queues of their projects only', async () => {
    const marker = await d.services.eventsLog.maxId();
    for (const project of [ids.bravo, ids.alpha]) {
      const lane = {
        project,
        name: 'queue',
        base: 'main',
        key: `events ${project}`,
        terms: 'terms',
        paused: false,
        entries: [],
      };
      await saveLane(d.daemon.ctx, lane, { ...lane, paused: true });
    }
    /**
     * @param {Record<string, string>} headers - The caller
     * @returns {Promise<any>} What the stream sent first.
     */
    const heard = async headers => {
      const { body } = await get(
        headers,
        '/api/v1/events/recent?limit=10&types=merge.updated'
      );

      return body.events
        .filter((/** @type {any} */ event) => event.id > marker)
        .map((/** @type {any} */ event) => event.subject);
    };
    const all = await heard(sessions.member);
    assert.equal(all.length, 2);
    const own = await heard(sessions.scoped);
    assert.deepEqual(own, [{ kind: 'project', id: ids.alpha }]);
  });

  it('reads only the log entries about their projects, never the audit log', async () => {
    await d.services.audit.record({
      actor: 'cli',
      via: 'socket',
      action: 'settings.set',
      target: `${SECRET}-setting`,
    });

    const mine = await get(sessions.scoped, '/api/v1/logs?limit=200');
    assert.equal(mine.status, 200);
    assert.ok(
      mine.body.entries.some(
        (/** @type {any} */ entry) => entry.subject?.id === ids.alphaJob
      ),
      'its job is in the log'
    );
    assert.equal(
      mine.body.entries.some(
        (/** @type {any} */ entry) => entry.source === 'audit'
      ),
      false
    );
    assert.deepEqual(leaks(mine.text), []);

    const project = await get(
      sessions.scoped,
      `/api/v1/logs?project=${SECRET}`
    );
    assert.equal(project.status, 404);

    const owner = await get(sessions.owner, '/api/v1/logs?categories=admin');
    assert.ok(
      owner.body.entries.some(
        (/** @type {any} */ entry) => entry.type === 'settings.set'
      )
    );

    const member = await get(sessions.member, '/api/v1/logs?categories=admin');
    assert.deepEqual(member.body.entries, []);

    const alpha = await get(
      sessions.owner,
      `/api/v1/logs?project=alpha&minLevel=info&subject=job:${ids.alphaJob}&node=${d.daemon.ctx.nodeId}&since=1h`
    );
    assert.ok(alpha.body.entries.length > 0);
    assert.ok(
      alpha.body.entries.every(
        (/** @type {any} */ entry) => entry.subject?.id === ids.alphaJob
      )
    );

    const paged = await get(sessions.scoped, '/api/v1/logs?limit=1');
    assert.equal(paged.body.entries.length, 1);
    assert.equal(typeof paged.body.next, 'string');
    const next = await get(
      sessions.scoped,
      `/api/v1/logs?limit=1&before=${encodeURIComponent(paged.body.next)}`
    );
    assert.notEqual(next.body.entries[0]?.id, paged.body.entries[0]?.id);

    const bad = await get(sessions.owner, '/api/v1/logs?minLevel=loud');
    assert.equal(bad.status, 400);

    for (const cursor of ['1:event:abc', '99999999999999999999999:event:1']) {
      const wrong = await get(
        sessions.owner,
        `/api/v1/logs?before=${encodeURIComponent(cursor)}`
      );
      assert.equal(wrong.status, 400, cursor);
    }
  });

  it('finds and counts only jobs of their projects in a search', async () => {
    const search = `/api/v1/jobs?limit=1&q=${encodeURIComponent('job TITLE')}`;
    const own = await get(sessions.scoped, search);
    assert.deepEqual(
      own.body.jobs.map((/** @type {any} */ job) => job.id),
      [ids.alphaJob]
    );
    assert.equal(own.body.total, 1);
    assert.equal(own.body.offset, 0);

    for (const q of [`${SECRET} job title`, ids.bravoJob, 'vo']) {
      const guessed = await get(
        sessions.scoped,
        `/api/v1/jobs?q=${encodeURIComponent(q)}`
      );
      assert.deepEqual(guessed.body, { jobs: [], total: 0, offset: 0 }, q);
    }

    const all = await get(sessions.owner, search);
    assert.equal(all.body.total, 2);
  });

  it('matches a search only on what their scope leaves of an entry', async () => {
    await d.services.eventsLog.append('job.updated', {
      data: {
        jobIds: [ids.alphaJob, ids.bravoJob],
        projectIds: [ids.alpha, ids.bravo],
      },
    });

    const guessed = await get(
      sessions.scoped,
      `/api/v1/logs?minLevel=debug&q=${encodeURIComponent(ids.bravoJob)}`
    );
    assert.equal(guessed.status, 200);
    assert.equal(
      guessed.body.entries.some(
        (/** @type {any} */ entry) => entry.type === 'job.updated'
      ),
      false
    );

    const own = await get(
      sessions.scoped,
      `/api/v1/logs?minLevel=debug&q=${encodeURIComponent(ids.alphaJob)}`
    );
    assert.ok(
      own.body.entries.some(
        (/** @type {any} */ entry) => entry.type === 'job.updated'
      )
    );
  });

  it('shows daemon errors to admins alone', async () => {
    await d.services.logs.record('daemon.log', {
      data: { level: 'error', msg: 'daemon error for admins' },
    });

    const owner = await get(sessions.owner, '/api/v1/logs?q=daemon%20error');
    assert.equal(owner.body.entries.length, 1);

    for (const session of [sessions.member, sessions.scoped]) {
      const page = await get(session, '/api/v1/logs?q=daemon%20error');
      assert.deepEqual(page.body.entries, []);

      const recent = await get(
        session,
        '/api/v1/events/recent?types=daemon.log'
      );
      assert.deepEqual(recent.body.events, []);
    }

    const recent = await get(
      sessions.owner,
      '/api/v1/events/recent?types=daemon.log'
    );
    assert.equal(recent.body.events.length, 1);
  });

  it(
    'ends their stream once their permissions change',
    { timeout: 10_000 },
    async t => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const since = await d.services.eventsLog.maxId();
      const response = await d.httpFetch(`/api/v1/events?since=${since}`, {
        headers: sessions.moving,
      });
      assert.equal(response.status, 200);
      await d.services.people.update(ids.moving, {
        permissions: { actions: ['ask'], projects: ['alpha', SECRET] },
      });
      t.mock.timers.tick(EVENT_SCOPE_RECHECK_MS + 1);
      const late = await d.services.queue.enqueue(
        { project: 'alpha', title: 'alpha after the change', prompt: 'p' },
        { by: 'cli' }
      );
      const text = await response.text();
      assert.ok(!text.includes(late.id), 'the stream ended instead');
      await d.services.queue.cancel(late.id, { by: 'cli' });
    }
  );

  it('scopes the MCP queue and leaves owners reading everything', async () => {
    const body = BODIES['POST /mcp'];
    const scoped = await get(sessions.scoped, '/mcp', {
      method: 'POST',
      body,
    });
    assert.equal(scoped.status, 200);
    assert.deepEqual(leaks(scoped.text), []);
    const owner = await get(sessions.owner, '/mcp', { method: 'POST', body });
    assert.equal(owner.status, 200, owner.text);
    assert.match(owner.text, /bravo job title/);
  });

  it('leaves owners and people of every project reading everything', async () => {
    for (const who of ['owner', 'member']) {
      const headers = /** @type {Record<string, string>} */ (sessions[who]);
      const jobs = await get(headers, '/api/v1/jobs');
      const listed = new Set(
        jobs.body.jobs.map((/** @type {any} */ job) => job.id)
      );
      assert.ok(listed.has(ids.alphaJob), who);
      assert.ok(listed.has(ids.bravoJob), who);
      const other = await get(headers, `/api/v1/jobs/${ids.bravoJob}`);
      assert.equal(other.status, 200, who);
      const board = await get(headers, '/api/v1/board');
      assert.equal(board.status, 200, who);
      const approvals = await get(headers, '/api/v1/approvals');
      assert.equal(approvals.body.approvals.length, 4, who);
      const child = await get(headers, `/api/v1/jobs/${ids.childJob}`);
      assert.equal(child.body.parentId, ids.bravoJob, who);
      const requests = await get(headers, '/api/v1/requests');
      assert.equal(requests.body.requests.length, 2, who);
      const usage = await get(headers, '/api/v1/usage');
      assert.equal(usage.body.totals.costUsd, 601, who);
    }
  });

  it('rejects a continuation from the previous daemon without waiting for expiry', async () => {
    const clock = { now: () => 1000 };
    const auth = /** @type {const} */ ({
      actor: 'reader',
      via: 'web',
      role: 'observer',
    });
    const first = continuation(clock, auth, undefined, {});
    const token = first.encode(42);
    assert.ok(token);
    assert.equal(first.decode(token), '42');

    // A separate module instance starts with a new daemon key.
    const url = new URL('../continuation.mjs?restart', import.meta.url);
    const restarted = await import(url.href);
    const next = restarted.continuation(clock, auth, undefined, {});
    assert.throws(() => next.decode(token), { code: 'E_INVALID_CONTINUATION' });
  });

  it('shares a history rate limit across feeds for each principal', async () => {
    const reader = await sessionOf('Frequent reader', { roles: ['member'] });
    const pages = await Promise.all(
      Array.from({ length: 21 }, (_, i) =>
        get(reader.headers, i % 2 ? '/api/v1/events/recent' : '/api/v1/logs')
      )
    );
    assert.equal(pages.filter(page => page.status === 429).length, 1);
    const other = await get(sessions.owner, '/api/v1/logs');
    assert.equal(other.status, 200);
  });

  it('protects sparse activity and log continuations across users, filters and scopes', async t => {
    const reader = await sessionOf('Pager', {
      roles: ['member'],
      permissions: { actions: ['ask'], projects: ['alpha'] },
    });
    const visible = await d.services.eventsLog.append('job.updated', {
      data: { jobIds: [ids.alphaJob], projectIds: [ids.alpha] },
    });
    const hidden = await d.services.eventsLog.append('job.updated', {
      data: { jobIds: [ids.bravoJob], projectIds: [ids.bravo] },
    });
    // Exercise the real scope filter without committing 2,000 transactions.
    const rows = Array.from({ length: 2000 }, (_, i) => ({
      ...hidden,
      id: 9876543210123 + 1999 - i,
    }));
    rows.push(visible);
    t.mock.method(
      d.services.eventsLog,
      'recent',
      async (
        /** @type {{before?:number,limit?:number,types?:string[]}} */ {
          before: boundary = Infinity,
          limit = 500,
          types,
        }
      ) => {
        assert.equal(types, undefined);
        return rows.filter(row => row.id < boundary).slice(0, limit);
      }
    );
    const logs = rows.slice(-801).map(row => ({
      ...row,
      source: 'event',
      sourceId: String(row.id),
      id: `e${row.id}`,
    }));
    t.mock.method(
      d.services.logs,
      'list',
      async (
        /** @type {{before?:string,limit:number,q?:string}} */ {
          before: cursor,
          limit,
          q,
        }
      ) => {
        assert.equal(q, undefined);
        const start = cursor
          ? logs.findIndex(row => row.sourceId === cursor.split(':')[2]) + 1
          : 0;
        const entries = logs.slice(start, start + limit);
        const last = entries.at(-1);
        return {
          entries,
          next:
            last && start + limit < logs.length
              ? `${last.at}:event:${last.sourceId}`
              : null,
        };
      }
    );
    const pages = [];
    for (const [url, field, changed] of [
      [
        '/api/v1/events/recent?limit=10&types=job.updated',
        'events',
        'job.deleted',
      ],
      ['/api/v1/logs?limit=1&since=24h&q=job.updated', 'entries', 'other'],
    ]) {
      const first = await get(reader.headers, url);
      assert.deepEqual(first.body[field], []);
      assert.equal(first.body.exhausted, false);
      assert.equal(first.body.scanned, field === 'events' ? 2000 : 800);
      const token = first.body.next;
      assert.equal(typeof token, 'string');
      assert.ok(!token.includes('9876543210123'));
      assert.ok(!Buffer.from(token, 'base64url').includes('9876543210123'));
      const path = `${url}&before=${token}`;
      const second = await get(reader.headers, path);
      assert.deepEqual(second.body[field][0].data.jobIds, [ids.alphaJob]);
      const foreign = await get(sessions.scoped, path);
      assert.equal(foreign.status, 400);
      const changedFilter = await get(
        reader.headers,
        path.replace('job.updated', changed)
      );
      assert.equal(changedFilter.status, 400);
      const forged = Buffer.from(token, 'base64url');
      forged.writeUInt8(forged.readUInt8(20) ^ 1, 20);
      const tampered = await get(
        reader.headers,
        `${url}&before=${forged.toString('base64url')}`
      );
      assert.equal(tampered.status, 400);
      assert.equal(tampered.body.error.code, 'E_INVALID_CONTINUATION');
      pages.push(path);
    }
    const now = d.daemon.ctx.clock.now();
    const clock = t.mock.method(
      d.daemon.ctx.clock,
      'now',
      () => now + 16 * 60_000
    );
    for (const path of pages) {
      const rejected = await get(reader.headers, path);
      assert.equal(rejected.status, 400);
      assert.equal(rejected.body.error.code, 'E_INVALID_CONTINUATION');
    }
    clock.mock.restore();
    await d.services.people.update(reader.id, {
      permissions: { actions: ['ask'], projects: ['alpha', SECRET] },
    });
    for (const path of pages) {
      const rejected = await get(reader.headers, path);
      assert.equal(rejected.status, 400);
    }
  });
});

it('filters linked issue associations in job detail, job list and queue', async () => {
  const project = await d.services.projects.get(ids.alpha);
  const { repo } = issueProvider({
    ...project,
    source: 'https://github.com/acme/alpha.git',
  });
  const local = {
    ...repo,
    kind: /** @type {const} */ ('issue'),
    key: '12',
    url: 'https://github.com/acme/alpha/issues/12',
    title: 'stale forge title',
    state: null,
    refreshedAt: 1,
  };
  const foreign = {
    ...local,
    projectId: ids.bravo,
    key: '13',
    path: 'acme/bravo',
    connectionId: 'private-connection',
    url: 'https://github.com/acme/bravo/issues/13',
  };
  const job = await d.services.jobs.get(ids.alphaJob);
  await d.services.issues.add(
    job,
    [local, foreign].map(item => ({ ...item, authorized: true })),
    {
      actor: 'admin',
      via: 'test',
    }
  );
  for (const path of ['/jobs', '/queue', `/jobs/${job.id}`]) {
    const response = await get(sessions.scoped, `/api/v1${path}`);
    assert.equal(response.status, 200);
    const shown =
      response.body.jobs?.find(
        /**
         * @param {typeof job} candidate
         * @returns {boolean}
         */ candidate => candidate.id === job.id
      ) ?? response.body;
    assert.deepEqual(shown.links.issues, []);
    assert.doesNotMatch(response.text, /private-connection|stale forge title/);
  }
});

it('scopes person search, profile resolution and projectless mentions', async () => {
  const author = await d.services.people.create({
    name: 'Scoped Author',
    roles: ['member'],
    permissions: { actions: ['ask'], projects: ['alpha'] },
  });
  const target = await d.services.people.create({
    name: 'Private Person',
    roles: ['member'],
    permissions: { actions: ['ask'], projects: ['bravo'] },
  });
  for (const project of ['', '&project=alpha']) {
    const search = await get(
      sessions.scoped,
      `/api/v1/references/search?kind=person&q=Private${project}`
    );
    assert.equal(search.status, 200);
    assert.deepEqual(search.body.items, []);
    const profile = await get(
      sessions.scoped,
      `/api/v1/references/resolve?ref=@${target.id}${project}`
    );
    assert.equal(profile.status, 200);
    assert.equal(profile.body.item, null);
  }
  const agents = await get(
    sessions.scoped,
    '/api/v1/references/search?kind=person&q='
  );
  assert.doesNotMatch(agents.text, /agent-/);
  const noticesBefore = await d.services.kv.keys(OUTBOX_NAMESPACE);
  await notifyMentions(d.daemon.ctx, `Hello @${target.id}`, author.id);
  const noticesAfter = await d.services.kv.keys(OUTBOX_NAMESPACE);
  assert.deepEqual(noticesAfter, noticesBefore);
});
for (const source of /** @type {const} */ (['chat', 'web'])) {
  it(`checks current project access on list and detail for a ${source} request`, async () => {
    const reader = await sessionOf(`reader-${source}`, {
      roles: ['member'],
      permissions: { actions: ['ask'], projects: ['alpha', SECRET] },
    });
    const { requests, people } = d.services;
    const { id } = await requests.post({
      source,
      text: 'Any updates?',
      fromLabel: source,
      personId: reader.id,
    });
    await requests.reply(id, 'general', { by: 'test' });
    await requests.reply(id, 'allowed', { by: 'test', projectId: ids.alpha });
    await requests.reply(id, 'private', { by: 'test', projectId: ids.bravo });

    for (const revoked of [false, true]) {
      if (revoked) {
        await people.update(reader.id, {
          permissions: { actions: ['ask'], projects: ['alpha'] },
        });
        const project = await get(
          reader.headers,
          `/api/v1/projects/${ids.bravo}`
        );
        assert.equal(project.status, 404);
      }
      for (const path of ['/api/v1/requests', `/api/v1/requests/${id}`]) {
        const { status, body } = await get(reader.headers, path);
        assert.equal(status, 200);
        const thread = body.requests ? body.requests[0] : body;
        assert.equal(thread.id, id);
        assert.deepEqual(
          thread.replies
            .map((/** @type {any} */ reply) => reply.text)
            .toSorted(),
          revoked ? ['allowed', 'general'] : ['allowed', 'general', 'private'],
          path
        );
      }
    }
  });
}

it('shows only visible jobs and current samples on their executing node', async () => {
  const { nodes, queue, samples } = d.services;
  const nodeId = 'builder';
  await nodes.register({
    id: nodeId,
    name: 'Builder',
    role: 'satellite',
    version: '1',
    capacity: 8,
  });
  const pool = {
    at: Date.now(),
    used: 88,
    max: 100,
    reserved: 0,
    hostFree: 100,
    reserve: 20,
    enforcedMax: null,
    pressure: false,
    reason: null,
  };
  const aggregate = poolReading.parse({
    ...pool,
    jobs: [{ id: ids.bravoJob, title: 'private' }],
  });
  assert.deepEqual(aggregate, pool);
  await nodes.heartbeat(nodeId, { stats: { pool: aggregate } });
  /** @type {string[]} */
  const visible = [];
  /** @type {string[]} */
  const hidden = [];
  for (const project of ['alpha', 'bravo']) {
    const job = await queue.enqueue(
      {
        project,
        title: `${project} on builder`,
        prompt: 'test',
        nodeAffinity: nodeId,
        priority: 100,
      },
      { by: 'cli' }
    );
    const lease = await queue.lease({ nodeId, capacity: 8 });
    assert.ok(lease);
    assert.equal(lease.id, job.id);
    await queue.markRunning(job.id, lease.leaseToken);
    const input = {
      subjectKind: /** @type {const} */ ('job'),
      subjectId: job.id,
      nodeId,
    };
    if (project === 'bravo') {
      await samples.record({ ...input, at: 1, rssBytes: 97 });
      hidden.push(job.id);
      continue;
    }
    await samples.record({
      ...input,
      rssBytes: 42,
      data: { memoryEstimate: 55 },
    });
    await samples.record({ ...input, nodeId: 'other', rssBytes: 80 });
    visible.push(job.id);
  }
  const answer = await get(sessions.scoped, '/api/v1/capacity');
  assert.equal(answer.status, 200);
  const builder = answer.body.nodes.find(
    (/** @type {any} */ n) => n.name === 'Builder'
  );
  assert.equal(builder.pool.used, 88);
  assert.equal(builder.jobs.length, 1);
  assert.equal(builder.jobs[0].id, visible[0]);
  assert.equal(builder.jobs[0].current, 42);
  assert.ok(!answer.text.includes(hidden[0]));
  const status = await get(sessions.scoped, '/api/v1/cluster/status');
  assert.ok(!status.text.includes(hidden[0]));
  await nodes.heartbeat(nodeId, { stats: { pool: { ...pool, at: 1 } } });
  const stale = await get(sessions.owner, '/api/v1/capacity');
  const worker = stale.body.nodes.find(
    (/** @type {any} */ n) => n.name === 'Builder'
  );
  assert.equal(worker.pool, null);
  assert.equal(worker.jobs.length, 2);
  const old = worker.jobs.find(
    (/** @type {any} */ job) => job.id === hidden[0]
  );
  assert.equal(old.current, null);
  assert.equal(old.estimate, null);
});

it('says why a node with agents has no room', async t => {
  const { nodes, runners } = d.services;
  for (const [id, capacity] of /** @type {const} */ ([
    ['held', 0],
    ['taken', 1],
    ['open', 2],
  ])) {
    await nodes.register({
      id,
      name: id,
      role: 'satellite',
      version: '1',
      capacity,
    });
  }
  t.mock.method(runners, 'slotsInUse', async () => 1);
  const answer = await get(sessions.scoped, '/api/v1/capacity');
  const reasons = Object.fromEntries(
    answer.body.nodes.map((/** @type {any} */ n) => [n.name, n.limitReason])
  );
  assert.equal(reasons.held, 'paused');
  assert.equal(reasons.taken, 'runners');
  assert.equal(reasons.open, null);
});
