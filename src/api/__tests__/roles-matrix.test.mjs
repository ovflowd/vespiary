import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { TOOLS } from '#mcp/server.mjs';
import { TOKEN_PERMISSIONS } from '#services/constants.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { call as callTool, connect, toolNames } from '#test/mcp-client.mjs';
import { routeModules } from '#test/route-modules.mjs';
import { createProject } from '#test/services.mjs';

import { webHeaders } from '../auth/__tests__/session-case.mjs';
import { ADMIN_ROUTES } from './fixtures/roles/admin.mjs';
import { REST_ROUTES } from './fixtures/roles/rest.mjs';
import { TOOL_ROUTES } from './fixtures/roles/tools.mjs';
import { WORK_ROUTES } from './fixtures/roles/work.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { Place, Route, Things } from './fixtures/roles/types.d.ts' */

const ORIGIN = 'https://hive.example';

/**
 * What each built-in role holds, written out here so that a change of a group
 * fails this test too. `approver` is `Approver (older)`.
 */
const TABLE = {
  read: ['ask'],
  triage: ['ask', 'request'],
  write: ['ask', 'request', 'queue', 'steer'],
  developer: ['ask', 'request', 'queue', 'steer', 'approve', 'land'],
  sre: ['ask', 'operate'],
  admin: [
    'ask',
    'request',
    'queue',
    'steer',
    'approve',
    'operate',
    'manage',
    'land',
  ],
  owner: [
    'ask',
    'request',
    'queue',
    'steer',
    'approve',
    'operate',
    'manage',
    'own',
    'land',
  ],
  approver: ['ask', 'request', 'approve', 'queue'],
};

/** The groups whose `approve`, held everywhere, reaches what has no project. */
const SERVER_APPROVERS = new Set(['owner', 'approver']);

/** @typedef {{ name: string, group: keyof typeof TABLE, everywhere: boolean }} Persona */

/** @type {Persona[]} */
const PERSONAS = [
  .../** @type {const} */ ([
    'read',
    'triage',
    'write',
    'developer',
    'sre',
    'admin',
    'owner',
  ]).flatMap(group => [
    { name: group, group, everywhere: true },
    { name: `${group}-alpha`, group, everywhere: false },
  ]),
  { name: 'approver', group: 'approver', everywhere: true },
];

/**
 * Whether a persona is to be let in.
 *
 * @param {Persona} persona - Who calls
 * @param {string} needs - The route's class: `public`, `none`, `owner`, or
 * permissions (`read` for any group) joined by `|`, with `@P` for the object's
 * project or `@S` for what belongs to none
 * @param {Place} place - Whose object the call is about
 * @returns {boolean} True when they are
 */
const allows = (persona, needs, place) => {
  const { group, everywhere } = persona;

  if (needs === 'public' || needs === 'none') {
    return needs === 'public';
  }

  if (needs === 'owner') {
    return group === 'owner' && everywhere;
  }

  const [wanted = '', scope] = needs.split('@');
  const held = wanted
    .split('|')
    .filter(need => need === 'read' || TABLE[group].includes(need));

  if (scope === 'S') {
    return (
      everywhere &&
      held.some(need => need !== 'approve' || SERVER_APPROVERS.has(group))
    );
  }

  return held.length > 0 && (scope !== 'P' || everywhere || place === 'alpha');
};

/** @type {Record<string, Route>} */
const ROUTES = { ...WORK_ROUTES, ...ADMIN_ROUTES, ...REST_ROUTES };

/** @type {TestDaemon} */
let d;

/** One host per call, so that no rate limit is shared. */
let host = 0;

/** @type {Map<string, () => Promise<Record<string, string>>>} */
const sessions = new Map();
/** @type {Map<string,string>} */
const people = new Map();

/**
 * Adds a person with a passkey.
 *
 * @param {Persona} persona - Who
 * @returns {Promise<void>}
 */
const addPersona = async ({ name, group, everywhere }) => {
  const { id } = await d.services.people.create({
    name,
    // Nobody can be put in `Approver (older)` as a group.
    ...(group === 'approver'
      ? { roles: ['approver'] }
      : {
          groups: [{ group, projects: everywhere ? null : ['alpha'] }],
        }),
  });
  people.set(name, id);
  await d.services.webSessions.addCredential({
    id: `cred-${name}`,
    userLabel: name,
    personId: id,
    publicKey: new Uint8Array([1]),
  });

  sessions.set(name, async () => {
    // A new one for every call: some routes end the session they came by.
    const { sessionId } = await d.services.webSessions.create({
      credentialId: `cred-${name}`,
      ttlMs: 3_600_000,
    });

    return {
      ...webHeaders(d.services, sessionId),
      origin: ORIGIN,
    };
  });
};

before(async () => {
  d = await startTestDaemon({ modules: routeModules() });
  await d.services.settings.update('dashboard', { origins: [ORIGIN] });
  // A disabled issue policy would refuse even people who may steer work.
  for (const name of ['alpha', 'bravo']) {
    const project = await createProject(d.services, name);
    await d.services.projects.update(project.id, {
      providerOverrides: { issues: { writes: true } },
    });
  }

  for (const persona of PERSONAS) {
    await addPersona(persona);
  }
});

after(() => d.stop());

/**
 * A job, an approval of it and a request, for one call to act on.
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

  return { job: job.id, approval: approval.ref, request: request.id };
};

/**
 * Made only for the calls to a task: a project holds only so many open ones.
 *
 * @param {Place} project - The project
 * @returns {Promise<string>} A task somebody else wrote
 */
const makeTask = async project => {
  const { id } = await d.services.tasks.add(
    { project, title: 'Planned' },
    { by: 'cli', personId: null, steer: true }
  );

  return id;
};

/** How many boards the calls made. */
let boardMakers = 0;

/**
 * @param {Place} project - The project
 * @returns {Promise<string>} A shared board that names it alone
 */
const makeBoard = async project => {
  const named = await d.services.projects.get(project);
  const board = await d.services.tasks.addBoard(
    { name: 'Shared', shared: true, projects: [named.id] },
    // A maker has only so many, and the calls need many.
    { by: `maker-${(boardMakers += 1)}`, personId: null, scope: null }
  );

  return board.id;
};

/** How many goals the calls made. */
let goalsMade = 0;

/**
 * @param {Place} project - The project
 * @returns {Promise<string>} A goal of it
 */
const makeGoal = async project => {
  const { id } = await d.services.tasks.addGoal(
    { project, title: `Shared goal ${(goalsMade += 1)}` },
    { by: 'cli', personId: null, steer: true }
  );

  return id;
};

/** @type {Map<string, Things>} */
const shared = new Map();

/**
 * What a call is about: nothing another call may have changed.
 *
 * @param {Place} place - The project
 * @returns {Promise<Things>} Its ids
 */
const things = async place => {
  const known = shared.get(place);

  if (known) {
    return known;
  }

  const made = await makeThings(place);
  shared.set(place, made);

  return made;
};

/**
 * @param {string} url - The route pattern
 * @param {Place} place - The project
 * @returns {Promise<Things>} What a call to the route is about
 */
const thingsFor = async (url, place) => {
  const ids = await things(place);

  const board = url.startsWith('/api/v1/tasks/boards/');

  if (url.startsWith('/api/v1/tasks/goals/') && !ids.goal) {
    ids.goal = await makeGoal(place);
  }

  if ((board || url.startsWith('/api/v1/tasks/planned/')) && !ids.task) {
    ids.task = await makeTask(place);
  }

  if (board && !ids.board) {
    ids.board = await makeBoard(place);
  }

  return ids;
};

/**
 * @param {string} url - A route below `/tasks`
 * @param {Things} ids - What there is
 * @returns {string | undefined} The id it names: a board's, a goal's or a
 * task's
 */
const taskThingOf = (url, ids) => {
  if (url.startsWith('/api/v1/tasks/boards/')) {
    return ids.board;
  }

  return url.startsWith('/api/v1/tasks/goals/') ? ids.goal : ids.task;
};

/**
 * The path of a route with something of a place in it.
 *
 * @param {string} url - The route pattern
 * @param {Place} place - The project
 * @param {Things} ids - What there is
 * @returns {string} The path
 */
const pathOf = (url, place, ids) => {
  const [, , , area] = url.split('/');
  const own = {
    jobs: ids.job,
    requests: ids.request,
    projects: place,
    tasks: taskThingOf(url, ids),
  }[area ?? ''];

  return url
    .replace(':ref', ids.approval)
    .replace(':id', own ?? 'x0')
    .replaceAll(/:[A-Za-z]+/g, 'x0')
    .replaceAll('*', 'x0');
};

/**
 * Calls a route.
 *
 * @param {string} key - The route, as `METHOD /pattern`
 * @param {Persona} persona - Who calls
 * @param {Place} place - Whose things the call is about
 * @returns {Promise<number>} The status
 */
const call = async (key, persona, place) => {
  const [method = '', url = ''] = key.split(' ');
  const route = ROUTES[key];
  const writes = method !== 'GET' && method !== 'DELETE';
  const ids = await thingsFor(url, place);
  const headers = await (sessions.get(persona.name) ?? assert.fail())();
  host += 1;
  const response = await d.daemon.server.app.inject({
    method: /** @type {any} */ (method),
    url:
      typeof route === 'object' && route.path
        ? route.path(place, ids)
        : pathOf(url, place, ids),
    remoteAddress: `10.${host >> 16}.${(host >> 8) & 255}.${host & 255}`,
    headers: {
      ...headers,
      ...(writes && { 'content-type': 'application/json' }),
    },
    ...(writes && {
      payload: (typeof route === 'object' && route.body?.(place, ids)) || {},
    }),
  });
  const { statusCode } = response;

  // What was refused is as it was.
  if (method !== 'GET' && ![401, 403, 404].includes(statusCode)) {
    shared.clear();
  }

  return statusCode;
};

/** @returns {string[]} Every route as `METHOD /pattern`, HEAD left out */
const routeKeys = () =>
  [
    ...new Set(
      d.daemon.server.routes.flatMap(({ method, url }) =>
        method
          .filter(one => one !== 'HEAD' && one !== 'OPTIONS')
          .map(one => `${one} ${url}`)
      )
    ),
  ].toSorted();

describe('what each role may call', () => {
  it('has a class for every route, and none for a route that is gone', () => {
    const served = routeKeys();
    const listed = [WORK_ROUTES, ADMIN_ROUTES, REST_ROUTES].flatMap(table =>
      Object.keys(table)
    );

    assert.deepEqual(
      served.filter(key => !listed.includes(key)),
      [],
      'routes without a class'
    );
    assert.deepEqual(
      listed.filter(key => !served.includes(key)),
      [],
      'classes without a route'
    );
    assert.equal(listed.length, served.length, 'a route is listed twice');
  });

  it('lets in exactly whom the class of each route names', async () => {
    const wrong = [];
    let calls = 0;

    for (const key of routeKeys()) {
      const route = ROUTES[key];

      if (!route) {
        continue;
      }

      const { needs, hides, refusedOnly } =
        typeof route === 'string'
          ? { needs: route, hides: false, refusedOnly: false }
          : route;
      const scoped = needs.endsWith('@P');

      for (const persona of PERSONAS) {
        for (const place of /** @type {Place[]} */ (
          scoped ? ['alpha', 'bravo'] : ['alpha']
        )) {
          const expected = allows(persona, needs, place);

          if (expected && refusedOnly) {
            continue;
          }

          const status = await call(key, persona, place);
          const refused =
            status === 401 ||
            status === 403 ||
            ((scoped || hides) && status === 404);
          calls += 1;

          if (refused === expected) {
            wrong.push(`${key} (${place}) as ${persona.name}: ${status}`);
          }
        }
      }
    }

    assert.ok(calls > 4000, `only ${calls} calls were made`);
    assert.deepEqual(wrong, [], 'routes that let in otherwise than classed');
  });
});

it('lists exactly the personal MCP tools allowed by each HTTP route for every role', async () => {
  const rows = Object.entries(TOOL_ROUTES).flatMap(([key, names]) => {
    const route = ROUTES[key.replace(' /', ' /api/v1/')];
    const needs = typeof route === 'string' ? route : (route?.needs ?? key);
    assert.ok(route || ['owner', 'none'].includes(key), key);
    // Queue clear also accepts a single project, checked in the handler.
    return names.split(' ').map(name => ({
      name,
      needs: name === 'queue_clear' ? 'operate@P' : needs,
    }));
  });
  assert.deepEqual(
    rows.map(row => row.name).toSorted(),
    TOOLS.map(tool => tool.name).toSorted()
  );
  const wrong = [];
  for (const persona of PERSONAS) {
    const permissions = TOKEN_PERMISSIONS.filter(action =>
      action === 'owner'
        ? allows(persona, 'owner', 'alpha')
        : TABLE[persona.group].includes(action)
    );
    const { token } = await d.services.tokens.createFor({
      personId: people.get(persona.name) ?? assert.fail(),
      label: 'desk',
      permissions,
    });
    const client = await connect(d.url, token);
    const names = await toolNames(client);
    for (const place of /** @type {const} */ (['alpha', 'bravo'])) {
      const { job: id, approval: ref } = await makeThings(place);
      const inputs = {
        job_get: { id },
        queue_cancel: { id },
        queue_park: { id },
        queue_clear: { project: place },
        queue_enqueue: { project: place, title: 'Queued by MCP', prompt: 'p' },
        approval_deny: { ref },
      };
      for (const [name, args] of Object.entries(inputs)) {
        const row = rows.find(entry => entry.name === name) ?? assert.fail();
        const expected = allows(persona, row.needs, place);
        const result = await callTool(client, name, args);
        if (result.isError === expected) {
          wrong.push(`${persona.name} ${name} ${place} ${result.text}`);
        }
      }
    }
    await client.close();
    for (const { name, needs } of rows) {
      const expected = allows(persona, needs, 'alpha');
      if (names.includes(name) !== expected) {
        wrong.push(`${persona.name} ${name}`);
      }
    }
  }
  assert.deepEqual(wrong, []);
});
