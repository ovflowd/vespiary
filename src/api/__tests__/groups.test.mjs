import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { createEventBus } from '#core/events.mjs';
import { createLogger } from '#core/logger.mjs';
import { createSecrets } from '#core/secrets.mjs';
import { createServices } from '#services/index.mjs';
import { createDefaultModules } from '#src/modules.mjs';
import { TEST_KEY } from '#test/constants.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { webHeaders } from '../auth/__tests__/session-case.mjs';
import { authOfSession } from '../auth/rights.mjs';
import { accessHolds } from '../auth/scope/stream-access.mjs';
import { EVENT_SCOPE_RECHECK_MS } from '../constants.mjs';

/** @import { Services } from '#services/types.d.ts' */
/** @import { TestDaemon } from '#test/types.d.ts' */

const ORIGIN = 'https://hive.example';

/** @type {TestDaemon} */
let d;

before(async () => {
  d = await startTestDaemon({
    modules: createDefaultModules().map(module => ({
      name: module.name,
      ...(module.routes && { routes: module.routes.bind(module) }),
    })),
  });
  await d.services.settings.update('dashboard', { origins: [ORIGIN] });
  await createProject(d.services, 'site');
  await createProject(d.services, 'api');
});

after(() => d.stop());

/**
 * Starts a dashboard session for a new person.
 *
 * @param {Services} services - Where
 * @param {string} name - Their name
 * @param {any} person - Their groups or roles
 * @returns {Promise<{ id: string, sessionId: string }>} The person and the
 * session
 */
const signIn = async (services, name, person) => {
  const { id } = await services.people.create({ name, ...person });
  await services.webSessions.addCredential({
    id: `cred-${name}`,
    userLabel: 'laptop',
    personId: id,
    publicKey: new Uint8Array([1]),
  });
  const { sessionId } = await services.webSessions.create({
    credentialId: `cred-${name}`,
    ttlMs: 3_600_000,
  });

  return { id, sessionId };
};

/**
 * The headers of a dashboard session.
 *
 * @param {{ sessionId: string }} session - The session
 * @returns {Record<string, string>} The headers
 */
const headersOf = ({ sessionId }) => ({
  ...webHeaders(d.services, sessionId),
  origin: ORIGIN,
});

/**
 * Sends a request.
 *
 * @param {Record<string, string>} headers - Who asks
 * @param {string} method - The method
 * @param {string} url - The path under /api/v1
 * @param {unknown} [body] - A JSON body
 * @returns {Promise<{ status: number, body: any }>} The answer
 */
const send = async (headers, method, url, body) => {
  const response = await d.daemon.server.app.inject({
    method: /** @type {any} */ (method),
    url: `/api/v1${url}`,
    headers,
    ...(body === undefined ? {} : { payload: /** @type {any} */ (body) }),
  });

  return {
    status: response.statusCode,
    body: response.body ? response.json() : null,
  };
};

/**
 * Asks for an approval of a new job.
 *
 * @param {string} project - The job's project
 * @returns {Promise<{ jobId: string, ref: string }>} The job and the approval
 */
const pending = async project => {
  const job = await d.services.queue.enqueue(
    { project, title: `Fix ${project}`, prompt: 'p' },
    { by: 'cli' }
  );
  const { ref } = await d.services.approvals.create({
    kind: 'git.push',
    summary: `Push ${project}`,
    requestedBy: 'agent',
    jobId: job.id,
  });

  return { jobId: job.id, ref };
};

describe('groups over the API', () => {
  it('are managed by owners, and read by whoever reads everything', async () => {
    const owner = await signIn(d.services, 'Olga', { roles: ['owner'] });
    const member = await signIn(d.services, 'Max', { roles: ['member'] });
    const limited = await signIn(d.services, 'Lea', {
      groups: [{ group: 'triage', projects: ['site'] }],
    });
    const [olga, max, lea] = [owner, member, limited].map(headersOf);
    assert.ok(olga && max && lea);
    const made = await send(olga, 'POST', '/groups', {
      name: 'Night shift',
      permissions: ['queue'],
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const url = `/groups/${made.body.id}`;
    const listed = await send(max, 'GET', '/groups');
    assert.deepEqual(
      listed.body.groups.map((/** @type {any} */ group) => group.name),
      [
        'Owner',
        'Approver (older)',
        'Admin',
        'Developer',
        'Write',
        'SRE',
        'Triage',
        'Read',
        'Night shift',
      ]
    );

    for (const [method, path, body] of /** @type {const} */ ([
      ['POST', '/groups', { name: 'Mine', permissions: ['approve'] }],
      ['PATCH', url, { permissions: ['approve'] }],
      ['DELETE', url, undefined],
      ['PATCH', `/people/${member.id}`, { groups: [] }],
    ])) {
      const refused = await send(max, method, path, body);
      assert.equal(refused.status, 403, `${method} ${path}`);
    }

    const scoped = await send(lea, 'GET', '/groups');
    assert.equal(scoped.status, 403);
    const joined = await send(olga, 'PATCH', `/people/${member.id}`, {
      groups: [
        { group: 'Read', projects: null },
        { group: 'night shift', projects: ['site'] },
      ],
    });
    assert.equal(joined.status, 200, JSON.stringify(joined.body));
    const site = await d.services.projects.get('site');
    assert.deepEqual(joined.body.groups, [
      { group: 'read', name: 'Read', permissions: ['ask'], projects: null },
      {
        group: made.body.id,
        name: 'Night shift',
        permissions: ['queue'],
        projects: [site.id],
        projectNames: ['site'],
      },
    ]);
    const used = await send(olga, 'DELETE', url);
    assert.equal(used.status, 409);
    assert.match(used.body.error.message, /in use: take Max out/);
    const changed = await send(olga, 'PATCH', url, { name: 'Night' });
    assert.equal(changed.body.name, 'Night');
    await send(olga, 'PATCH', `/people/${member.id}`, { roles: ['member'] });
    const deleted = await send(olga, 'DELETE', url);
    assert.equal(deleted.status, 204);
    const audit = await d.services.audit.list({ limit: 50 });
    const actions = new Set(audit.map(({ action }) => action));

    for (const action of ['group.create', 'group.update', 'group.delete']) {
      assert.ok(actions.has(action), action);
    }
  });

  it('give a permission in the projects of their own group only', async () => {
    const { groups } = d.services;
    const ops = await groups.create({
      name: 'Ops',
      permissions: ['approve', 'queue'],
    });
    const mira = await signIn(d.services, 'Mira', {
      groups: [
        { group: 'read', projects: null },
        { group: ops.id, projects: ['site'] },
      ],
    });
    const headers = headersOf(mira);
    const site = await d.services.projects.get('site');
    const state = await send(headers, 'GET', '/auth/state');
    assert.equal(state.status, 200, JSON.stringify(state.body));
    assert.deepEqual(state.body.user.rights, {
      admin: false,
      actions: ['ask', 'approve', 'queue'],
      projects: null,
      groups: [
        { group: 'read', name: 'Read', permissions: ['ask'], projects: null },
        {
          group: ops.id,
          name: 'Ops',
          permissions: ['approve', 'queue'],
          projects: [site.id, 'site'],
        },
      ],
    });
    const mine = await pending('site');
    const theirs = await pending('api');
    const seen = await send(headers, 'GET', '/approvals');
    const refs = new Set(
      seen.body.approvals.map((/** @type {any} */ row) => row.ref)
    );
    assert.ok(refs.has(mine.ref) && refs.has(theirs.ref));

    for (const [{ jobId, ref }, status] of /** @type {const} */ ([
      [mine, 200],
      [theirs, 403],
    ])) {
      const approved = await send(headers, 'POST', `/approvals/${ref}/approve`);
      assert.equal(approved.status, status, JSON.stringify(approved.body));
      const parked = await send(headers, 'POST', `/jobs/${jobId}/park`);
      assert.equal(parked.status, status, JSON.stringify(parked.body));
    }

    const job = { title: 'More', prompt: 'p' };

    for (const [project, status] of /** @type {const} */ ([
      ['site', 201],
      ['api', 403],
    ])) {
      const queued = await send(headers, 'POST', '/queue', { ...job, project });
      assert.equal(queued.status, status, JSON.stringify(queued.body));
    }

    // Files are for whoever approves somewhere.
    const status = await send(headers, 'GET', '/status');
    assert.equal(status.body.chat.files, true, JSON.stringify(status.body));

    // The next request already goes by what the group allows then.
    await groups.update(ops.id, { permissions: ['approve'] });
    const late = await send(headers, 'POST', '/queue', {
      ...job,
      project: 'site',
    });
    assert.equal(late.status, 403);
  });

  it('end the open streams of their members when they change', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const { eventsLog, groups } = d.services;
    const ops = await groups.create({ name: 'Watch', permissions: ['queue'] });
    const watcher = await signIn(d.services, 'Wanda', {
      groups: [{ group: ops.id, projects: null }],
    });
    const since = await eventsLog.maxId();
    const response = await d.httpFetch(`/api/v1/events?since=${since}`, {
      headers: headersOf(watcher),
    });
    assert.equal(response.status, 200);
    await groups.update(ops.id, { permissions: [] });
    t.mock.timers.tick(EVENT_SCOPE_RECHECK_MS + 1);
    await eventsLog.append('alert', {
      data: { level: 'info', kind: 'test', text: 'after the change' },
    });
    const sent = await response.text();
    assert.doesNotMatch(sent, /after the change/);
  });
});

for (const driver of DRIVERS) {
  it(`a group changed on another node ends what its members have open here (${driver})`, async t => {
    await using here = await createTestServices({ driver });
    const elsewhere = createServices({
      store: here.store,
      events: createEventBus(),
      log: createLogger({ level: 'silent' }),
      clock: here.clock,
      secrets: createSecrets(TEST_KEY),
      paths: here.paths,
      nodeId: 'elsewhere',
    });
    await createProject(here.services, 'site');
    const ops = await elsewhere.groups.create({
      name: 'Ops',
      permissions: ['queue'],
    });
    const everyone = { group: 'read', projects: null };
    const member = await signIn(here.services, 'Mia', {
      groups: [everyone, { group: ops.id, projects: ['site'] }],
    });
    const other = await signIn(here.services, 'Otto', { groups: [everyone] });
    t.mock.timers.enable({ apis: ['Date'], now: here.clock.now() });
    /** @type {(() => Promise<boolean>)[]} */
    const holds = [];

    for (const { sessionId } of [member, other]) {
      const session = await here.services.webSessions.verify(sessionId, {
        ttlMs: 3_600_000,
      });
      assert.ok(session);
      const check = await accessHolds(here.services, authOfSession(session));
      holds.push(check);
    }

    /**
     * Asks both checks.
     *
     * @returns {Promise<boolean[]>} Whether each still holds
     */
    const ask = () => Promise.all(holds.map(check => check()));
    t.mock.timers.tick(EVENT_SCOPE_RECHECK_MS);
    const unchanged = await ask();
    assert.deepEqual(unchanged, [true, true]);
    await elsewhere.groups.update(ops.id, { permissions: ['approve'] });
    // A stream's timer has the same length, and may come a moment early.
    t.mock.timers.tick(EVENT_SCOPE_RECHECK_MS - 1);
    const after15s = await ask();
    assert.deepEqual(after15s, [false, true]);
  });
}
