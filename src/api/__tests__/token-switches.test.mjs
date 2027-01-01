import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import {
  BOX_IDS,
  BOXES,
  boxesShownFor,
  closeOver,
  defaultBoxes,
  lend,
} from '#access/catalogue.mjs';
import { widens } from '#access/reach.mjs';
import { OPEN_ROUTES, ROUTE_TAGS } from '#access/route-tags.mjs';
import { lentBoxes, PROMPT_TAGS, TOOL_TAGS } from '#access/tags.mjs';
import { authOfToken } from '#api/auth/rights.mjs';
import { TOOLS } from '#mcp/server.mjs';
import { mayUse } from '#mcp/tools/personal.mjs';
import { digestOf, narrowedDigest } from '#services/person-tokens.mjs';
import { TOKEN_FORMAT } from '#services/tokens.mjs';
import { buildApi } from '#test/in-process-api.mjs';
import { createProject } from '#test/services.mjs';

import { testSession } from '../auth/__tests__/session-case.mjs';

/** @import { Auth } from '#api/types.d.ts' */
/** @import { Person, TokenPermission } from '#services/types.d.ts' */
/** @typedef {Awaited<ReturnType<typeof buildApi>>} Api */
/** @typedef {Record<string, boolean>} Row - Whom a route let in, by permission */

/** What a token's list could hold before switches, but `owner`. */
const LISTED = /** @type {const} */ ([
  'ask',
  'request',
  'approve',
  'queue',
  'steer',
  'operate',
  'manage',
  'own',
]);
const NONE = 'none';
const DAY = 86_400_000;

/** @type {Api} */
let api;
let owner = '';
let developer = '';
let routes = /** @type {string[]} */ ([]);
/** @type {Map<string, Row>} */
const rows = new Map();
let sent = 0;

/**
 * @param {readonly string[]} list - Some of `LISTED`
 * @returns {string[][]} Every subset of it
 */
const subsets = list =>
  list.reduce(
    (all, item) => [...all, ...all.map(subset => [...subset, item])],
    [/** @type {string[]} */ ([])]
  );

/**
 * @param {string} method - The method
 * @param {string} url - The path
 * @param {{ token?: string, headers?: Record<string, string>, body?: unknown, raw?: string }} [request]
 * - Who asks and what is sent
 * @returns {Promise<{ status: number, body: any }>} The answer
 */
const call = async (method, url, { token, headers, body, raw } = {}) => {
  sent += 1;
  const payload =
    raw ?? (body === undefined ? undefined : JSON.stringify(body));
  const response = await api.server.app.inject({
    method: /** @type {'GET'} */ (method),
    url,
    remoteAddress: `10.${sent >> 16}.${(sent >> 8) & 255}.${sent & 255}`,
    headers: {
      accept: 'application/json, text/event-stream',
      ...(token && { authorization: `Bearer ${token}` }),
      ...(payload !== undefined && { 'content-type': 'application/json' }),
      ...headers,
    },
    ...(payload !== undefined && { payload }),
  });
  const json = String(response.headers['content-type']).includes('json');

  return {
    status: response.statusCode,
    body: json && response.body ? JSON.parse(response.body) : response.body,
  };
};

/**
 * Whether each route lets a token in. A change gets a body that is no JSON, so
 * no handler of one runs, and a stream is closed once it answered.
 *
 * @param {string} token - The bearer token
 * @returns {Promise<Map<string, boolean>>} By route
 */
const reach = async token => {
  /** @type {Map<string, boolean>} */
  const let_in = new Map();

  for (const route of routes) {
    const [method = '', url = ''] = route.split(' ');
    sent += 1;
    const response = await api.server.app.inject({
      method: /** @type {'GET'} */ (method),
      url: url.replaceAll(/:\w+/g, 'x').replaceAll('*', 'x'),
      remoteAddress: `10.${sent >> 16}.${(sent >> 8) & 255}.${sent & 255}`,
      headers: {
        authorization: `Bearer ${token}`,
        ...(method !== 'GET' && { 'content-type': 'application/json' }),
      },
      ...(method !== 'GET' && { payload: '{' }),
      payloadAsStream: true,
    });

    response.stream().destroy();
    let_in.set(route, ![401, 403].includes(response.statusCode));
  }

  return let_in;
};

/**
 * @param {string} personId - Whose
 * @param {{ permissions: string[] } | { access: string[] }} granted - With what
 * @returns {Promise<{ id: string, token: string, access?: string[] }>} A token
 */
const make = async (personId, granted) =>
  api.services.tokens.createFor({
    personId,
    label: 'probe',
    .../** @type {any} */ (granted),
  });

/**
 * @param {string} id - A token
 * @returns {Promise<any>} Its row
 */
const rowOf = id =>
  api.store.get('SELECT * FROM api_tokens WHERE id = ?', [id]);

/**
 * @param {Row} row - Whom a route let in
 * @param {readonly string[]} permissions - What the caller holds there
 * @returns {boolean} Whether its guard lets them: every guard takes any one of
 * its permissions
 */
const passes = (row, permissions) =>
  Boolean(row[NONE]) || permissions.some(permission => row[permission]);

/**
 * @param {string} route - A route
 * @param {readonly string[]} access - The switches of a token
 * @returns {boolean} What the tags say of it
 */
const opens = (route, access) => {
  const row = rows.get(route) ?? {};

  if (OPEN_ROUTES.has(route)) {
    return Boolean(row[NONE]);
  }

  const tag = ROUTE_TAGS.get(route);
  const lent = tag && lentBoxes(access, tag);

  return Boolean(lent) && passes(row, lend(lent ?? []).permissions);
};

before(async () => {
  api = await buildApi();
  ({ id: owner } = await api.services.people.create({
    name: 'Olive',
    roles: ['owner'],
  }));
  ({ id: developer } = await api.services.people.create({
    name: 'Dev',
    groups: [{ group: 'developer', projects: null }],
  }));
  routes = [
    ...new Set(
      api.server.routes.flatMap(({ method, url }) =>
        [method]
          .flat()
          .filter(one => !['HEAD', 'OPTIONS'].includes(one))
          .map(one => `${one} ${url}`)
      )
    ),
  ].toSorted();

  for (const name of [NONE, ...LISTED]) {
    const made = await make(owner, {
      permissions: name === NONE ? [] : [name],
    });
    const token = made.token;
    const let_in = await reach(token);

    for (const [route, allowed] of let_in) {
      rows.set(route, { ...rows.get(route), [name]: allowed });
    }
  }
});

after(() => api[Symbol.asyncDispose]());

/**
 * @param {Person} person - Whose
 * @param {string[]} permissions - Its list
 * @param {string[]} [access] - Its switches, once narrowed
 * @returns {Auth} Its caller
 */
const callerWith = (person, permissions, access) =>
  authOfToken({
    id: 't',
    label: 'x',
    role: 'observer',
    scope: null,
    expiresAt: null,
    person,
    permissions: /** @type {TokenPermission[]} */ (permissions),
    access,
  });

/**
 * @param {string} token - A token
 * @returns {string} Its secret
 */
const secretOf = token => TOKEN_FORMAT.exec(token)?.[2] ?? '';

/**
 * What a version from before switches compares a secret with.
 *
 * @param {string} id - The token
 * @param {string} secret - The secret
 * @returns {Promise<boolean>} Whether it would take it
 */
const olderTakes = async (id, secret) => {
  const row = await rowOf(id);

  return [digestOf(secret), digestOf(secret, true)].includes(row.token_hash);
};

/** @returns {Promise<string>} A pending gate question of no project */
const serverQuestion = async () => {
  const question = await api.services.approvals.create({
    kind: 'gate',
    summary: 'Change the server',
    requestedBy: 'token:script',
  });

  return question.ref;
};

/**
 * @param {string[]} access - Beside Activity
 * @returns {Promise<string>} A token
 */
const watcher = async access => {
  const made = await make(owner, {
    access: ['activity:read', ...access],
  });
  const token = made.token;

  return token;
};

/**
 * @param {string} token - The token
 * @param {string} method - The JSON-RPC method
 * @param {unknown} [params] - Its parameters
 * @returns {Promise<any>} The result or error
 */
const rpc = async (token, method, params = {}) => {
  const answer = await call('POST', '/mcp', {
    token,
    body: { jsonrpc: '2.0', id: 1, method, params },
  });

  assert.equal(answer.status, 200, JSON.stringify(answer.body));

  return answer.body;
};

describe('the tags', () => {
  it('cover every route a list of permissions reaches', () => {
    const untagged = routes.filter(
      route =>
        !ROUTE_TAGS.has(route) &&
        !OPEN_ROUTES.has(route) &&
        passes(rows.get(route) ?? {}, LISTED)
    );

    assert.deepEqual(untagged, []);
  });

  it('name only routes, tools, prompts and switches there are', async () => {
    const tools = new Set(TOOLS.map(tool => tool.name));

    assert.deepEqual(
      [...ROUTE_TAGS.keys(), ...OPEN_ROUTES].filter(
        route => !routes.includes(route)
      ),
      []
    );
    assert.deepEqual(
      [...TOOL_TAGS.keys()].filter(name => !tools.has(name)),
      []
    );
    const tags = [ROUTE_TAGS, TOOL_TAGS, PROMPT_TAGS].flatMap(found => [
      ...found.values(),
    ]);
    const named = new Set(
      tags.flatMap(tag => [...tag.any, ...tag.with, ...(tag.all ?? [])])
    );

    assert.deepEqual(
      [...named].filter(box => !BOXES.has(box)),
      []
    );
    assert.deepEqual(
      BOX_IDS.filter(box => !named.has(box)),
      [],
      'a switch that opens nothing'
    );
  });

  it('cover every tool a list of permissions reaches', async () => {
    const person = await api.services.people.get(owner, { idOnly: true });
    const all = authOfToken({
      id: 't',
      label: 'all',
      role: 'observer',
      scope: null,
      expiresAt: null,
      person,
      permissions: [...LISTED],
    });
    const untagged = TOOLS.filter(
      tool => !TOOL_TAGS.has(tool.name) && mayUse(tool, all)
    );

    assert.deepEqual(
      untagged.map(tool => tool.name),
      []
    );
  });
});

describe('a token with a list, saved as the switches it shows', () => {
  it('opens the same routes and tools for every list', async () => {
    const person = await api.services.people.get(owner, { idOnly: true });
    const differences = [];

    for (const permissions of subsets(LISTED)) {
      const shown = boxesShownFor(person, permissions);

      for (const route of routes) {
        const row = rows.get(route) ?? {};

        if (passes(row, permissions) !== opens(route, shown)) {
          differences.push(`${route} for ${permissions.join()}`);
        }
      }

      const listed = callerWith(person, permissions);
      const narrowed = callerWith(person, [], shown);

      for (const tool of TOOLS) {
        if (mayUse(tool, listed) !== mayUse(tool, narrowed)) {
          differences.push(`${tool.name} for ${permissions.join()}`);
        }
      }
    }

    assert.equal(subsets(LISTED).length, 256);
    assert.deepEqual(differences.slice(0, 20), []);
  });

  it('opens no more for a person who holds less than an owner', async () => {
    const person = await api.services.people.get(developer, { idOnly: true });
    const held = ['ask', 'request', 'approve', 'queue', 'steer'];
    /** @type {Map<string, Record<string, boolean>>} */
    const theirs = new Map();

    for (const name of [NONE, ...held]) {
      const made = await make(developer, {
        permissions: name === NONE ? [] : [name],
      });
      const token = made.token;
      const let_in = await reach(token);

      for (const [route, allowed] of let_in) {
        theirs.set(route, { ...theirs.get(route), [name]: allowed });
      }
    }

    const differences = [];

    for (const permissions of subsets(held)) {
      const shown = boxesShownFor(person, permissions);

      for (const route of routes) {
        const row = theirs.get(route) ?? {};
        const tag = ROUTE_TAGS.get(route);
        const lent = tag && lentBoxes(shown, tag);
        const now = OPEN_ROUTES.has(route)
          ? Boolean(row[NONE])
          : Boolean(lent) && passes(row, lend(lent ?? []).permissions);

        if (passes(row, permissions) !== now) {
          differences.push(`${route} for ${permissions.join()}`);
        }
      }
    }

    assert.deepEqual(differences.slice(0, 20), []);
  });

  it('is saved without anything to confirm, with exactly those switches', async () => {
    const person = await api.services.people.get(owner, { idOnly: true });
    const widened = [];

    for (const permissions of subsets(LISTED)) {
      const made = await make(owner, { permissions });
      const id = made.id;
      const shown = boxesShownFor(person, permissions);
      const saved = await api.services.tokens.edit({ id, access: shown });

      assert.deepEqual(saved.access, shown, permissions.join());
      assert.deepEqual(saved.permissions, []);

      if (saved.widened) {
        widened.push(permissions.join());
      }

      await api.services.tokens.revoke(id);
    }

    assert.deepEqual(widened, []);
  });

  it('shows landings only with both rights they take', async () => {
    const person = await api.services.people.get(owner, { idOnly: true });

    assert.ok(
      boxesShownFor(person, ['approve', 'steer']).includes('landings:write')
    );
    assert.ok(
      !boxesShownFor(person, ['approve', 'operate']).includes('landings:write')
    );
    assert.ok(!boxesShownFor(person, ['steer']).includes('landings:write'));
  });
});

describe('widening', () => {
  /** @type {Person} */
  let person;
  const free = defaultBoxes();

  before(async () => {
    person = await api.services.people.get(owner, { idOnly: true });
  });

  /**
   * @param {string[]} permissions - The list a token has
   * @param {string[]} access - The switches it gets
   * @returns {boolean} Whether that takes a passkey
   */
  const fromList = (permissions, access) =>
    widens(person, { permissions }, { permissions: [], access });

  it('is whatever lets the token reach more', () => {
    assert.equal(fromList([], free), false);
    assert.equal(fromList([], [...free, 'audit:read']), true);
    assert.equal(fromList([], [...free, 'runners:read']), true);
    assert.equal(fromList([], closeOver([...free, 'queue:write'])), true);
    assert.equal(fromList(['queue', 'steer'], ['queue:read']), false);
    assert.equal(
      fromList(
        ['approve', 'operate'],
        closeOver(['approvals:write', 'jobs:write', 'landings:write'])
      ),
      true
    );
  });

  it('between switches is a switch that was not on', () => {
    const narrow = { permissions: [], access: ['jobs:read', 'queue:read'] };

    assert.equal(
      widens(person, narrow, { permissions: [], access: ['jobs:read'] }),
      false
    );
    assert.equal(
      widens(person, narrow, {
        permissions: [],
        access: [...narrow.access, 'memory:read'],
      }),
      true
    );
    assert.equal(
      widens(person, narrow, { permissions: ['owner'], access: [] }),
      true
    );
    assert.equal(
      widens(person, { permissions: ['owner'], access: [] }, narrow),
      false
    );
  });

  it('counts the server approvals', () => {
    const approves = closeOver(['approvals:write']);

    assert.equal(
      widens(
        person,
        { permissions: [], access: approves },
        { permissions: [], access: [...approves, 'server-approvals:write'] }
      ),
      true
    );
  });
});

describe('a switch', () => {
  it('opens exactly the routes tagged with it', async () => {
    const wrong = [];

    for (const box of BOX_IDS) {
      const needs = BOXES.get(box)?.needs ?? [];
      const {
        id,
        token,
        access = [],
      } = await make(owner, {
        access: [box, ...needs],
      });
      const let_in = await reach(token);

      for (const route of routes) {
        if (let_in.get(route) !== opens(route, access)) {
          wrong.push(`${route} with ${box}: ${let_in.get(route)}`);
        }
      }

      await api.services.tokens.revoke(id);
    }

    assert.deepEqual(wrong.slice(0, 20), []);
  });

  it('with another opens what either is tagged with', () => {
    for (const [first, one] of BOX_IDS.entries()) {
      for (const other of BOX_IDS.slice(first + 1)) {
        const pair = [one, other];

        for (const [route, tag] of ROUTE_TAGS) {
          const lent = lentBoxes(pair, tag);
          const opened =
            pair.some(box => tag.any.includes(box)) &&
            (tag.all ?? []).every(box => pair.includes(box));

          assert.equal(lent !== null, opened, `${route} with ${pair}`);
          assert.ok(
            (lent ?? []).every(
              box => tag.any.includes(box) || tag.with.includes(box)
            )
          );
        }
      }
    }
  });

  it('is needed: what a new token starts with answers as an empty list', () => {
    const differences = routes.filter(
      route =>
        passes(rows.get(route) ?? {}, []) !== opens(route, defaultBoxes())
    );

    assert.deepEqual(differences, []);
  });
});

describe('creating and editing', () => {
  it('refuses more than the person holds, and a switch without its needs', async () => {
    await assert.rejects(
      make(developer, { access: ['delete:write'] }),
      /does not have: Delete projects: Write/
    );
    await assert.rejects(
      make(developer, { access: ['server-approvals:write'] }),
      /does not have/
    );
    await assert.rejects(
      make(owner, { access: ['landings:write'] }),
      /also needs Approvals: Write, Jobs: Write/
    );
    await assert.rejects(make(owner, { access: [] }), /at least one/);
    await assert.rejects(
      make(
        owner,
        /** @type {any} */ ({ access: ['jobs:read'], permissions: [] })
      ),
      /either access or permissions/
    );
  });

  it('turns on what comes with a switch, and keeps the owner switch alone', async () => {
    const one = await make(owner, { access: ['queue:write', 'jobs:write'] });

    assert.deepEqual(one.access, [
      'jobs:read',
      'jobs:write',
      'queue:read',
      'queue:write',
      'merge:read',
    ]);

    const all = await call('POST', '/api/v1/tokens', {
      headers: { authorization: '' },
      body: { label: 'x', access: ['owner'] },
    });

    assert.equal(all.status, 401);
    const full = await make(owner, { access: ['owner', 'jobs:read'] });
    const verified = await api.services.tokens.verify(full.token);

    assert.deepEqual(verified?.permissions, ['owner']);
    assert.equal(authOfToken(/** @type {any} */ (verified)).role, 'admin');
  });

  it('drops a switch this version does not know', async () => {
    const { id, token } = await make(owner, { access: ['jobs:read'] });

    await api.store.run('UPDATE api_tokens SET areas = ? WHERE id = ?', [
      JSON.stringify(['jobs:read', 'later:write']),
      id,
    ]);
    const verified = await api.services.tokens.verify(token);

    assert.deepEqual(verified?.access, ['jobs:read']);
  });

  it('lets a passkey session narrow, and asks it before it widens', async () => {
    const session = await testSession(api.services, {
      credentialId: 'dev-key',
      personId: developer,
      userLabel: 'desk',
      ttlMs: DAY,
    });
    await api.services.settings.update('dashboard', {
      origins: ['https://hive.example'],
    });
    const headers = { ...session.headers, origin: 'https://hive.example' };
    const { id, token } = await make(developer, { permissions: ['queue'] });
    const other = await make(owner, { permissions: [] });
    await api.clock.advance(DAY / 2);

    const theirs = await call('PATCH', `/api/v1/tokens/${other.id}`, {
      headers,
      body: { access: ['jobs:read'] },
    });
    assert.equal(theirs.status, 403, JSON.stringify(theirs.body));

    const narrowed = await call('PATCH', `/api/v1/tokens/${id}`, {
      headers,
      body: { access: ['queue:read'] },
    });
    assert.equal(narrowed.status, 200, JSON.stringify(narrowed.body));
    assert.deepEqual(narrowed.body.access, ['queue:read']);

    const widened = await call('PATCH', `/api/v1/tokens/${id}`, {
      headers,
      body: { access: ['queue:write'] },
    });
    assert.equal(widened.status, 403, JSON.stringify(widened.body));
    assert.equal(widened.body.error.code, 'E_CONFIRM');
    const row = await rowOf(id);
    assert.deepEqual(JSON.parse(row.areas), ['queue:read']);

    const still = await call('GET', '/api/v1/queue', { token });
    assert.equal(still.status, 200, 'the secret stays');
    const [entry] = await api.services.audit.list({ action: 'token.update' });
    assert.deepEqual(entry?.data.before, { permissions: ['queue'] });
    assert.deepEqual(entry?.data.after, {
      permissions: [],
      access: ['queue:read'],
    });
  });

  it('changes no token of an MCP client, nor a revoked one', async () => {
    const client = await api.services.tokens.createOAuth({
      label: 'client',
      clientId: 'c',
      ttl: DAY,
      personId: owner,
      permissions: [],
    });

    await assert.rejects(
      api.services.tokens.edit({ id: client.id, access: ['jobs:read'] }),
      { code: 'E_CONFLICT' }
    );
    const gone = await make(owner, { permissions: [] });
    await api.services.tokens.revoke(gone.id);
    await assert.rejects(
      api.services.tokens.edit({ id: gone.id, access: ['jobs:read'] }),
      { code: 'E_NOT_FOUND' }
    );
  });

  it('lists what each token shows as switches', async () => {
    const lands = await make(owner, { permissions: ['approve', 'operate'] });
    const listed = await api.services.tokens.list();
    const session = await testSession(api.services, {
      credentialId: 'olive-key',
      personId: owner,
      userLabel: 'desk',
      ttlMs: DAY,
    });
    const answer = await call('GET', '/api/v1/tokens', {
      headers: session.headers,
    });
    const shown = answer.body.tokens.find(
      (/** @type {any} */ item) => item.id === lands.id
    );

    assert.equal(shown.access, null);
    assert.ok(shown.switches.includes('machines:write'));
    assert.equal(shown.losesLandings, true);
    assert.equal(listed.find(item => item.id === lands.id)?.access, null);

    const switches = await call('GET', '/api/v1/tokens/access', {
      headers: session.headers,
    });
    assert.deepEqual(switches.body.defaults, defaultBoxes());
    assert.equal(switches.body.owner, true);
    assert.ok(switches.body.held.includes('delete:write'));
  });

  it('lists the most an old token can be converted to, as switches', async () => {
    const made = await api.services.tokens.create({
      label: 'old operator',
      role: 'operator',
    });
    await api.store.run('UPDATE api_tokens SET retired = 1 WHERE id = ?', [
      made.id,
    ]);
    const session = await testSession(api.services, {
      credentialId: 'olive-list',
      personId: owner,
      userLabel: 'desk',
      ttlMs: DAY,
    });
    const answer = await call('GET', '/api/v1/tokens', {
      headers: session.headers,
    });
    const shown = answer.body.tokens.find(
      (/** @type {any} */ item) => item.id === made.id
    );

    assert.ok(shown.convertibleSwitches.includes('queue:write'));
    assert.ok(!shown.convertibleSwitches.includes('projects:write'));

    // What is listed is what the conversion takes, and no more.
    await assert.rejects(
      api.services.tokenConversion.convert({
        id: made.id,
        personId: owner,
        access: [...shown.convertibleSwitches, 'projects:write'],
      }),
      /can't get: Projects: Write/
    );
    await api.services.tokenConversion.convert({
      id: made.id,
      personId: owner,
      access: shown.convertibleSwitches,
    });
  });
});

describe('the digest of a narrowed token', () => {
  it('is one no older version computes, whatever it is sent', () => {
    const spelled = `vsp_tok_1_person-token:${'a'.repeat(30)}`;

    assert.equal(TOKEN_FORMAT.exec(spelled), null);
    assert.equal(
      TOKEN_FORMAT.exec(`vsp_tok_1_person-token-2:${'a'.repeat(30)}`),
      null
    );
    assert.notEqual(TOKEN_FORMAT.exec(`vsp_tok_1_${'a'.repeat(30)}`), null);
  });

  it('wraps a new one, and an old one only once', async () => {
    const made = await make(owner, { access: ['jobs:read'] });
    const secret = secretOf(made.token);
    const created = await rowOf(made.id);

    assert.equal(created.token_hash, narrowedDigest(digestOf(secret, true)));
    const computed = await olderTakes(made.id, secret);
    assert.equal(computed, false);

    const old = await make(owner, { permissions: [] });
    await api.services.tokens.edit({ id: old.id, access: ['jobs:read'] });
    const once = await rowOf(old.id);
    await api.services.tokens.edit({ id: old.id, access: ['queue:read'] });
    const twice = await rowOf(old.id);

    assert.equal(twice.token_hash, once.token_hash);
    const wrapped = await olderTakes(old.id, secretOf(old.token));
    assert.equal(wrapped, false);
    const verified = await api.services.tokens.verify(old.token);
    assert.ok(verified);
  });

  it('stays wrapped on a converted token, used or not', async () => {
    /** @returns {Promise<{ id: string, token: string }>} A retired one */
    const retired = async () => {
      const made = await api.services.tokens.create({
        label: 'old',
        role: 'operator',
      });
      await api.store.run('UPDATE api_tokens SET retired = 1 WHERE id = ?', [
        made.id,
      ]);

      return made;
    };
    const switched = await retired();

    await assert.rejects(
      api.services.tokenConversion.convert({
        id: switched.id,
        personId: owner,
        access: ['delete:write'],
      }),
      /can't get: Delete projects: Write/
    );
    await api.services.tokenConversion.convert({
      id: switched.id,
      personId: owner,
      access: ['queue:write'],
    });

    const taken = await olderTakes(switched.id, secretOf(switched.token));
    assert.equal(taken, false);
    const first = await api.services.tokens.verify(switched.token);
    assert.deepEqual(first?.access, ['queue:read', 'queue:write']);
    const used = await olderTakes(switched.id, secretOf(switched.token));
    assert.equal(used, false);
    const again = await api.services.tokens.verify(switched.token);
    assert.ok(again);

    const edited = await retired();
    await api.services.tokenConversion.convert({
      id: edited.id,
      personId: owner,
    });
    await api.services.tokens.edit({ id: edited.id, access: ['jobs:read'] });

    const kept = await api.services.tokens.verify(edited.token);
    assert.ok(kept);
    const accepted = await olderTakes(edited.id, secretOf(edited.token));
    assert.equal(accepted, false);
  });
});

describe('what a handler asks beyond its route', () => {
  it('takes Queue: Write to queue a job from follow-ups', async () => {
    const without = await make(owner, {
      access: ['jobs:read', 'jobs:write', 'cleanup:write'],
    });

    for (const url of ['/api/v1/followups/job', '/api/v1/followups/clean-up']) {
      const answer = await call('POST', url, {
        token: without.token,
        body: {},
      });

      assert.equal(answer.status, 403, JSON.stringify(answer.body));
      assert.match(answer.body.error.message, /Queue: Write/);
    }
  });

  it('keeps server approvals for their switch', async () => {
    const ref = await serverQuestion();
    const without = await make(owner, { access: ['approvals:write'] });
    const denied = await call('POST', `/api/v1/approvals/${ref}/deny`, {
      token: without.token,
      body: {},
    });

    assert.equal(denied.status, 403, JSON.stringify(denied.body));

    const holding = await make(owner, {
      access: ['approvals:write', 'server-approvals:write'],
    });
    const answered = await call('POST', `/api/v1/approvals/${ref}/deny`, {
      token: holding.token,
      body: {},
    });

    assert.equal(answered.status, 200, JSON.stringify(answered.body));
  });

  it('keeps withdrawing for the clean-up switch, whatever lends manage', async () => {
    const ref = await serverQuestion();
    const projects = await make(owner, {
      access: ['approvals:write', 'projects:write'],
    });
    const refused = await call('POST', '/api/v1/approvals/bulk-decide', {
      token: projects.token,
      body: { ids: [ref], action: 'cancel' },
    });

    assert.deepEqual(refused.body.decided, [], JSON.stringify(refused.body));
    assert.match(refused.body.skipped[0].reason, /Clean-up and replies/);

    const local = await make(owner, {
      access: ['approvals:write', 'cleanup:write'],
    });
    const kept = await call('POST', `/api/v1/approvals/${ref}/cancel`, {
      token: local.token,
      body: {},
    });

    assert.equal(kept.status, 403, JSON.stringify(kept.body));

    const clean = await make(owner, {
      access: ['approvals:write', 'cleanup:write', 'server-approvals:write'],
    });
    const withdrawn = await call('POST', '/api/v1/approvals/bulk-decide', {
      token: clean.token,
      body: { ids: [ref], action: 'cancel' },
    });

    assert.deepEqual(withdrawn.body.decided, [ref]);
  });

  it('takes Jobs: Write to decide many at once', async () => {
    const ref = await serverQuestion();
    const narrow = await make(owner, {
      access: ['approvals:write', 'server-approvals:write'],
    });
    const answer = await call('POST', '/api/v1/approvals/bulk-decide', {
      token: narrow.token,
      body: { ids: [ref], action: 'review', reviewChoice: 'another' },
    });

    assert.equal(answer.status, 403, JSON.stringify(answer.body));
  });
});

describe('what Activity shows', () => {
  /** @type {string} */
  let project;
  /** @type {string} */
  let job;

  before(async () => {
    ({ id: project } = await createProject(api.services, 'shown'));
    ({ id: job } = await api.services.queue.enqueue(
      { project, title: 'Secret work', prompt: 'p' },
      { by: 'token:script' }
    ));
    await api.services.approvals.create({
      kind: 'gate',
      summary: 'Secret question',
      requestedBy: 'token:script',
      jobId: job,
    });
  });

  it('in events and the log follows the other reads', async () => {
    const alone = await watcher([]);
    const jobs = await watcher(['jobs:read', 'queue:read']);

    for (const path of ['/api/v1/events/recent', '/api/v1/logs']) {
      const hidden = await call('GET', path, { token: alone });
      const seen = await call('GET', path, { token: jobs });

      assert.equal(hidden.status, 200, JSON.stringify(hidden.body));
      assert.doesNotMatch(JSON.stringify(hidden.body), /"job\.|"approval\./);
      assert.match(JSON.stringify(seen.body), /"job\.|"queue\./);
      assert.doesNotMatch(JSON.stringify(seen.body), /"approval\./);
    }
  });

  it('shows the audit log only with its switch', async () => {
    await api.services.audit.record({
      actor: 'cli',
      via: 'socket',
      action: 'project.update',
      target: 'x',
    });
    const without = await watcher(['projects:write']);
    const holding = await watcher(['audit:read']);
    const hidden = await call('GET', '/api/v1/logs', { token: without });
    const seen = await call('GET', '/api/v1/logs', { token: holding });

    assert.doesNotMatch(JSON.stringify(hidden.body), /project\.update/);
    assert.match(JSON.stringify(seen.body), /project\.update/);
  });

  it('leaves out of the status what the switches do not read', async () => {
    const narrow = await watcher([]);
    const alone = await call('GET', '/api/v1/status', { token: narrow });

    assert.equal(alone.status, 200);
    assert.equal(alone.body.jobs, undefined);
    assert.equal(alone.body.approvals, undefined);
    assert.equal(alone.body.orchestrator, undefined);
    assert.ok(alone.body.hidden.includes('jobs'));

    const everything = await make(owner, { access: defaultBoxes() });
    const all = await call('GET', '/api/v1/status', {
      token: everything.token,
    });

    assert.equal(all.body.hidden, undefined);
    assert.ok(all.body.jobs);
  });

  it('keeps notices to the rows that are on', async () => {
    const narrow = await watcher([]);
    const holding = await watcher(['approvals:read', 'approvals:write']);
    const alone = await call('GET', '/api/v1/notifications', {
      token: narrow,
    });
    const approvals = await call('GET', '/api/v1/notifications', {
      token: holding,
    });

    assert.doesNotMatch(JSON.stringify(alone.body), /Secret question/);
    assert.match(JSON.stringify(approvals.body), /Secret question/);
  });

  it('takes every work read for the board', async () => {
    const narrow = await watcher(['jobs:read']);
    const everything = await make(owner, { access: defaultBoxes() });
    const some = await call('GET', '/api/v1/board', { token: narrow });
    const all = await call('GET', '/api/v1/board', {
      token: everything.token,
    });

    assert.equal(some.status, 403);
    assert.match(some.body.error.message, /needs all of Jobs: Read/);
    assert.equal(all.status, 200);
  });
});

describe('over MCP', () => {
  it('has only the tools, resources and prompts of the switches', async () => {
    const made = await make(owner, { access: ['queue:read'] });
    const token = made.token;
    const tools = await rpc(token, 'tools/list');
    const resources = await rpc(token, 'resources/list');
    const prompts = await rpc(token, 'prompts/list');

    assert.deepEqual(
      tools.result.tools.map((/** @type {any} */ tool) => tool.name).toSorted(),
      ['jobs_unacked', 'queue_list']
    );
    assert.deepEqual(
      resources.result.resources.map(
        (/** @type {any} */ resource) => resource.name
      ),
      ['queue']
    );
    assert.deepEqual(
      prompts.result.prompts.map((/** @type {any} */ prompt) => prompt.name),
      ['triage_queue']
    );
    const other = await rpc(token, 'tools/call', {
      name: 'jobs_list',
      arguments: {},
    });
    assert.match(JSON.stringify(other), /not found/);
  });

  it("runs a tool with its switches' permissions", async () => {
    const made = await make(owner, { access: ['projects:write'] });
    const token = made.token;
    const listed = await rpc(token, 'tools/list');
    const names = new Set(
      listed.result.tools.map((/** @type {any} */ tool) => tool.name)
    );

    assert.ok(names.has('git_cleanup'));
    assert.ok(names.has('list_projects'));
    assert.ok(!names.has('followups_clean_up'), 'that is Clean-up');
    assert.ok(!names.has('job_delete'));
  });
});
