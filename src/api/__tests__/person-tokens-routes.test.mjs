import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { isDeepStrictEqual } from 'node:util';

import { startTestDaemon } from '#test/daemon.mjs';
import { routeModules } from '#test/route-modules.mjs';
import { createProject } from '#test/services.mjs';

import { webHeaders } from '../auth/__tests__/session-case.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { RouteEntry } from '../types.d.ts' */

/** @typedef {{ status: number, error?: string, body: unknown }} Answer */
/** @typedef {'x0' | 'alpha' | 'bravo'} Place */
/** @typedef {{ job: string, approval: string, request: string }} Things */

const ORIGIN = 'https://hive.example';

/** @type {(reason: string, keys: string[]) => Record<string, string>} */
const reasons = (reason, keys) =>
  Object.fromEntries(keys.map(key => [key, reason]));

/**
 * The routes that answer a person's token otherwise than their session, each
 * with why. Everywhere else a token with all of its person's permissions gets
 * the same answer. A new route belongs here only with a reason a reviewer
 * agrees with.
 *
 * @type {Record<string, string>}
 */
const SESSION_ONLY = {
  ...reasons('says who is calling, and how; its rights are compared below', [
    'GET /api/v1/auth/state',
  ]),
  ...reasons("shows the session's passkeys, for the page of a person", [
    'GET /api/v1/auth/profile',
  ]),
  ...reasons("the dashboard's own socket and chat, which are its session's", [
    'GET /api/v1/live',
    'GET /api/v1/messaging/web/messages',
    'POST /api/v1/messaging/web/messages',
    'POST /api/v1/messaging/web/read',
    'POST /api/v1/messaging/web/conversations',
    'GET /api/v1/messaging/web/commands',
    'GET /api/v1/messaging/web/uploads/:id',
    'PUT /api/v1/messaging/web/uploads',
    'DELETE /api/v1/messaging/web/uploads/:id',
  ]),
  ...reasons('tokens are managed in person: a stolen one finds no others', [
    'GET /api/v1/tokens',
    'DELETE /api/v1/tokens/:id',
    'GET /api/v1/tokens/access',
    'PATCH /api/v1/tokens/:id',
  ]),
  ...reasons('marks and mutes notices: a token may not silence its person', [
    'POST /api/v1/notifications',
  ]),
  ...reasons('an owner lets reviews go on without asking in person only', [
    'GET /api/v1/standing-approvals',
    'DELETE /api/v1/standing-approvals/:ref',
  ]),
  ...reasons('a stolen token may not cut a person off from their chats', [
    'DELETE /api/v1/people/:id/identities/:platform/:platformId',
  ]),
  ...reasons('a person accepts the terms of a service themselves', [
    'POST /api/v1/accounts',
    'POST /api/v1/sources/remotes',
    'POST /api/v1/integrations/terms/challenge',
    'POST /api/v1/integrations/terms/install',
    'POST /api/v1/integrations/:id/terms',
  ]),
  ...reasons('browser notifications belong to the dashboard session', [
    'GET /api/v1/notifications/push',
    'POST /api/v1/notifications/push',
    'POST /api/v1/notifications/push/check',
    'POST /api/v1/notifications/push/:id/test',
    'DELETE /api/v1/notifications/push/:id',
  ]),
  ...reasons('a person connects Git themselves, for whom it then speaks', [
    'GET /api/v1/auth/profile/git',
    'POST /api/v1/auth/profile/git/accounts',
    'PATCH /api/v1/auth/profile/git/accounts/:id',
    'DELETE /api/v1/auth/profile/git/accounts/:id',
    'POST /api/v1/auth/profile/git/accounts/:id/test',
    'POST /api/v1/auth/profile/git/device',
    'POST /api/v1/auth/profile/git/device/:id/poll',
    'GET /api/v1/auth/profile/git/device/:id/qr',
    'DELETE /api/v1/auth/profile/git/device/:id',
    'POST /api/v1/auth/profile/git/profiles',
    'PATCH /api/v1/auth/profile/git/profiles/:id',
    'DELETE /api/v1/auth/profile/git/profiles/:id',
  ]),
  ...reasons('a person links their own accounts, in their own session', [
    'GET /api/v1/auth/profile/git/links',
  ]),
  ...reasons('sends commits to an address typed in this session', [
    'POST /api/v1/jobs/:id/recover-push',
  ]),
  ...reasons('answers the consent page this session saw', [
    'POST /oauth/authorize',
  ]),
};

/**
 * What a route tells sessions alone, while the rest of its answer is the
 * same: private notes, not even how many there are. `POST /memories` leaves
 * them out as well (`person-tokens.test.mjs`).
 *
 * @type {Record<string, string>}
 */
const PRIVATE = { 'GET /api/v1/status': 'memories' };

/**
 * Not called here, each with why.
 *
 * @type {Record<string, string>}
 */
const UNCALLED = {
  ...reasons('streams until the caller leaves', [
    'GET /api/v1/events',
    'GET /api/v1/audit/stream',
    'GET /api/v1/orchestrator/pane/stream',
    'GET /api/v1/orchestrators/:id/pane/stream',
  ]),
  ...reasons('starts a program or asks another host; for owners only', [
    'POST /api/v1/orchestrator/start',
    'POST /api/v1/orchestrator/restart',
    'POST /api/v1/updates/check',
    'POST /api/v1/janitor/run',
  ]),
};

/** What moves on between two calls, and which session or passkey is one's own. */
const VOLATILE = new Set([
  'now',
  'at',
  'uptime',
  'uptimeSec',
  'asOf',
  'startedAt',
  'lastSeenAt',
  'lastSeenAgoMs',
  'lastUsedAt',
  'createdAt',
  'updatedAt',
  'checkedAt',
  'expiresAt',
  'generatedAt',
  'since',
  'until',
  'cpu',
  'mem',
  'memory',
  'load',
  'disk',
  'next',
  'current',
]);

/** @type {TestDaemon} */
let d;

/** One host per call, so that no rate limit is shared. */
let host = 0;

/** @type {Record<string, { session: () => Promise<Record<string, string>>, token: Record<string, string> }>} */
const callers = {};

/** The ids of what each call acts on, read as one word in the answers. */
/** @type {Map<string, string>} */
const words = new Map();

/** Everybody the test is made for, each with a token of all they may do. */
const PEOPLE = /** @type {const} */ ([
  'owner',
  'approver',
  'member',
  'limited',
]);

/**
 * Adds a person with a passkey, and a token with all of their permissions.
 *
 * @param {string} name - Their name
 * @param {any} person - Their roles or groups
 * @param {string[]} permissions - What the token may do
 * @returns {Promise<void>}
 */
const addCaller = async (name, person, permissions) => {
  const { id } = await d.services.people.create({ name, ...person });
  await d.services.webSessions.addCredential({
    id: `cred-${name}`,
    userLabel: name,
    personId: id,
    publicKey: new Uint8Array([1]),
  });
  const { token } = await d.services.tokens.createFor({
    personId: id,
    label: name,
    permissions: /** @type {any} */ (permissions),
  });

  callers[name] = {
    session: async () => {
      // A new one for every call: some routes end the session they came by.
      const { sessionId } = await d.services.webSessions.create({
        credentialId: `cred-${name}`,
        ttlMs: 3_600_000,
      });

      return {
        ...webHeaders(d.services, sessionId),
        origin: ORIGIN,
      };
    },
    token: { authorization: `Bearer ${token}`, origin: ORIGIN },
  };
};

before(async () => {
  d = await startTestDaemon({ modules: routeModules() });
  await d.services.settings.update('dashboard', { origins: [ORIGIN] });
  await createProject(d.services, 'alpha');
  await createProject(d.services, 'bravo');
  const all = ['ask', 'request', 'approve', 'queue'];
  const crew = await d.services.groups.create({
    name: 'Crew',
    permissions: /** @type {any} */ (all),
  });
  await addCaller('owner', { roles: ['owner'] }, ['owner']);
  await addCaller('approver', { roles: ['approver'] }, all);
  await addCaller('member', { roles: ['member'] }, ['ask', 'request']);
  await addCaller(
    'limited',
    { groups: [{ group: crew.id, projects: ['alpha'] }] },
    all
  );
});

after(() => d.stop());

/** @type {Map<string, [Things, Things]>} */
const shared = new Map();

/** @type {Place[]} */
const PLACES = ['x0', 'alpha', 'bravo'];

/**
 * Whether a route is about one thing, whose project matters.
 *
 * @param {string} key - The route
 * @returns {boolean} True when it names one, in its path or its body
 */
const isNamed = key => /:(id|ref)\b/.test(key) || Object.hasOwn(BODIES, key);

/**
 * What the calls of a session and of a token are about, each their own:
 * nothing another call may have changed.
 *
 * @param {string} project - The project
 * @returns {Promise<[Things, Things]>} Their ids
 */
const things = async project => {
  const known = shared.get(project);

  if (known) {
    return known;
  }

  const mine = await makeThings(project);
  const theirs = await makeThings(project);
  shared.set(project, [mine, theirs]);

  return [mine, theirs];
};

/**
 * A job, an approval of it and a request of a project, for one call to act on.
 *
 * @param {string} project - The project
 * @returns {Promise<Things>} Their ids
 */
const makeThings = async project => {
  const { queue, approvals, requests } = d.services;
  const job = await queue.enqueue(
    { project, title: 'Work', prompt: 'p' },
    { by: 'cli' }
  );
  const approval = await approvals.create({
    kind: 'git.push',
    summary: 'Push it',
    requestedBy: 'agent',
    jobId: job.id,
  });
  const request = await requests.post({
    title: 'Help',
    text: 'please',
    source: 'cli',
    fromLabel: 'cli',
  });
  words.set(job.id, 'JOB');
  words.set(approval.ref, 'APPROVAL');
  words.set(approval.id, 'APPROVAL-ID');
  words.set(request.id, 'REQUEST');

  return { job: job.id, approval: approval.ref, request: request.id };
};

/**
 * A body the route understands; the rest get an empty one.
 *
 * @type {Record<string, (place: Place, ids: Things) => unknown>}
 */
const BODIES = {
  'POST /api/v1/queue': place => ({
    project: place === 'x0' ? 'alpha' : place,
    title: 'New',
    prompt: 'p',
  }),
  'POST /api/v1/requests': () => ({ title: 'Question', text: 'why?' }),
  'POST /api/v1/requests/:id/reply': () => ({ text: 'so' }),
  'POST /api/v1/jobs/:id/comments': () => ({ text: 'fine' }),
  'POST /api/v1/jobs/:id/model': () => ({ provider: 'codex' }),
  'PATCH /api/v1/jobs/:id/model': () => ({ provider: 'codex' }),
  'POST /api/v1/jobs/:id/move': () => ({ to: 'top' }),
  'POST /api/v1/jobs/:id/priority': () => ({ priority: 3 }),
  'POST /api/v1/approvals/bulk-decide': (_place, { approval }) => ({
    action: 'deny',
    ids: [approval],
  }),
  'POST /api/v1/memories': () => ({ action: 'list' }),
};

/**
 * The path of a route with something of a place in it.
 *
 * @param {string} url - The route pattern
 * @param {Place} place - A project, or `x0` for ids that name nothing
 * @param {Things} ids - What there is
 * @returns {string} The path
 */
const pathOf = (url, place, ids) => {
  const [, , , area] = url.split('/');
  const own =
    place === 'x0'
      ? undefined
      : { jobs: ids.job, requests: ids.request, projects: place }[area ?? ''];

  return url
    .replace(':ref', place === 'x0' ? 'x0' : ids.approval)
    .replace(':id', own ?? 'x0')
    .replaceAll(/:[A-Za-z]+/g, 'x0')
    .replaceAll('*', 'x0');
};

/**
 * An answer without what differs between any two calls.
 *
 * @param {unknown} value - A part of the body
 * @returns {unknown} The part
 */
const steady = value => {
  if (Array.isArray(value)) {
    return value.map(steady);
  }

  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !VOLATILE.has(key))
        .map(([key, item]) => [key, steady(item)])
    );
  }

  return typeof value === 'string' ? (words.get(value) ?? value) : value;
};

/**
 * Calls a route.
 *
 * @param {string} key - The route, as `METHOD /pattern`
 * @param {Place} place - Whose things the call is about
 * @param {Record<string, string>} headers - The caller's
 * @param {Things} ids - What the call is about
 * @returns {Promise<Answer>} The answer
 */
const call = async (key, place, headers, ids) => {
  const [method = '', url = ''] = key.split(' ');
  const writes = method !== 'GET' && method !== 'DELETE';
  host += 1;
  const response = await d.daemon.server.app.inject({
    method: /** @type {any} */ (method),
    url: pathOf(url, place, ids),
    remoteAddress: `10.${host >> 16}.${(host >> 8) & 255}.${host & 255}`,
    headers: {
      ...headers,
      ...(writes && { 'content-type': 'application/json' }),
    },
    ...(writes && { payload: BODIES[key]?.(place, ids) ?? {} }),
  });
  const json = String(response.headers['content-type']).includes('json');
  const body = json && response.body ? response.json() : null;

  return {
    status: response.statusCode,
    ...(body?.error && { error: body.error.code }),
    // What a call changed is another thing for each caller.
    body:
      method === 'GET' && response.statusCode === 200
        ? steady(withoutPrivate(key, body))
        : null,
  };
};

/**
 * An answer without what only sessions are told.
 *
 * @param {string} key - The route
 * @param {any} body - The answer
 * @returns {unknown} The rest
 */
const withoutPrivate = (key, body) => {
  const { [PRIVATE[key] ?? '']: _private, ...rest } = body ?? {};

  return Array.isArray(body) ? body : body && rest;
};

/** @returns {string[]} Every route as `METHOD /pattern`, HEAD left out */
const routeKeys = () => [
  ...new Set(
    d.daemon.server.routes.flatMap(({ method, url }) =>
      method
        .filter(one => one !== 'HEAD' && one !== 'OPTIONS')
        .map(one => `${one} ${url}`)
    )
  ),
];

/**
 * @param {string} key - The route
 * @returns {RouteEntry[]} What the server registered for it
 */
const entriesOf = key => {
  const [method = '', url] = key.split(' ');

  return d.daemon.server.routes.filter(
    route => route.url === url && route.method.includes(method)
  );
};

/**
 * Whether a route may ask for a passkey, which no token can give. A token must
 * then never get further than the session, which has just confirmed: it is
 * refused, or told of a mistake in the request in another order.
 *
 * @param {string} key - The route
 * @returns {boolean} True when it names a line of the sensitive actions
 */
const asksPasskey = key => entriesOf(key).some(route => route.sensitive);

/**
 * Whether a route refuses every token, whatever its session is answered.
 *
 * @param {string} key - The route
 * @returns {boolean} True when it is marked so
 */
const refusesTokens = key => entriesOf(key).some(route => route.noToken);

/**
 * Whether the answers may differ: the session was asked for its passkey, and
 * the token got no further.
 *
 * @param {string} key - The route
 * @param {{ status: number }} wanted - The session's answer
 * @param {{ status: number }} got - The token's
 * @returns {boolean} True when they may
 */
const isExcused = (key, wanted, got) => {
  const refused = got.status >= 400 && got.status < 500;

  return (
    asksPasskey(key) && refused && (got.status === 403 || wanted.status >= 400)
  );
};

/**
 * What a route answers a session and a token of the same person, where they
 * differ.
 *
 * @param {string} name - The person
 * @param {string} key - The route
 * @param {Place} place - Whose things the calls are about
 * @returns {Promise<string | null>} Both answers, or null for the same one
 */
const compare = async (name, key, place) => {
  const { session, token } = callers[name] ?? assert.fail(name);
  const project = place === 'x0' ? 'alpha' : place;
  const reads = key.startsWith('GET ');
  const [mine, other] = await things(project);
  // Each caller gets their own things where the call may change them.
  const theirs = reads ? mine : other;
  const cookie = await session();
  const wanted = await call(key, place, cookie, mine);
  const got = await call(key, place, token, theirs);

  // What was refused is as it was.
  if (!reads && (wanted.status < 400 || got.status < 400)) {
    shared.clear();
  }

  // No token changes people or sign-ins (`no-token.test.mjs`).
  if (refusesTokens(key)) {
    return got.status === 403 ? null : `${key}: a token got ${got.status}`;
  }

  if (isDeepStrictEqual(got, wanted)) {
    return null;
  }

  return isExcused(key, wanted, got)
    ? null
    : `${key} (${place}): ${firstDifference(wanted, got)}`;
};

/**
 * Where two answers part, short enough to read.
 *
 * @param {any} wanted - The session's
 * @param {any} got - The token's
 * @param {string} [path] - Where in the answer
 * @returns {string} The place, and both values
 */
const firstDifference = (wanted, got, path = '') => {
  if (wanted && got && typeof wanted === 'object' && typeof got === 'object') {
    for (const key of new Set([...Object.keys(wanted), ...Object.keys(got)])) {
      if (!isDeepStrictEqual(wanted[key], got[key])) {
        return firstDifference(wanted[key], got[key], `${path}.${key}`);
      }
    }
  }

  return `${path} expected ${JSON.stringify(wanted)?.slice(0, 80)}, got ${JSON.stringify(got)?.slice(0, 80)} for the token`;
};

describe('a token with everything its person may do', () => {
  it('only shows linked Git accounts in the dashboard session', async () => {
    const key = 'GET /api/v1/auth/profile/git/links';
    const none = { job: '', approval: '', request: '' };
    for (const name of PEOPLE) {
      const { session, token } = callers[name] ?? assert.fail(name);
      const cookie = await session();
      const wanted = await call(key, 'x0', cookie, none);
      const got = await call(key, 'x0', token, none);
      assert.equal(wanted.status, 200, name);
      assert.equal(got.status, 403, name);
    }
  });

  for (const name of PEOPLE) {
    it(`gets the same answer as the ${name}'s session on every route`, async () => {
      const different = [];
      let count = 0;

      for (const key of routeKeys()) {
        if (Object.hasOwn(UNCALLED, key) || Object.hasOwn(SESSION_ONLY, key)) {
          continue;
        }

        for (const place of isNamed(key) ? PLACES : PLACES.slice(0, 1)) {
          const difference = await compare(name, key, place);
          count += 1;

          if (difference) {
            different.push(difference);
          }
        }
      }

      assert.ok(count > 300, `only ${count} calls were made`);
      assert.deepEqual(different, [], 'routes that treat the token otherwise');
    });
  }

  it("has its person's rights, in the words the dashboard is told them", async () => {
    for (const name of PEOPLE) {
      const { session, token } = callers[name] ?? assert.fail(name);
      const cookie = await session();
      const none = { job: '', approval: '', request: '' };
      const key = 'GET /api/v1/auth/state';
      const first = await call(key, 'x0', cookie, none);
      const second = await call(key, 'x0', token, none);
      const [wanted, got] = [first, second].map(
        ({ body }) => /** @type {any} */ (body).user
      );
      assert.deepEqual(plainRights(got), plainRights(wanted), name);
      assert.deepEqual(got.person, wanted.person);
      assert.equal(got.via, 'token');
    }
  });

  it('has no exception that no longer exists', () => {
    const served = routeKeys();
    const stale = [
      ...Object.keys(SESSION_ONLY),
      ...Object.keys(UNCALLED),
      ...Object.keys(BODIES),
      ...Object.keys(PRIVATE),
    ].filter(key => !served.includes(key));
    assert.deepEqual(stale, []);
  });
});

/**
 * Rights without the names of projects, which only one of the two reads.
 *
 * @param {any} user - Who is calling
 * @returns {unknown} What they may do, and where
 */
const plainRights = ({ rights }) => ({
  ...rights,
  groups: rights.groups.map(
    (/** @type {any} */ { projectNames: _names, ...group }) => group
  ),
});
