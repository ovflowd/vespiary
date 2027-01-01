import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it, mock } from 'node:test';

import { OPERATIONS } from '#api/openapi/operations/index.mjs';
import { TOOLS } from '#mcp/server.mjs';
import { TOKEN_PERMISSIONS } from '#services/constants.mjs';
import { allowToken } from '#test/allow-token.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { call as callTool, connect } from '#test/mcp-client.mjs';
import { routeModules } from '#test/route-modules.mjs';
import { createProject } from '#test/services.mjs';
import { withStore } from '#test/sessions.mjs';

import { webHeaders } from '../auth/__tests__/session-case.mjs';
import { ADMIN_ROUTES } from './fixtures/roles/admin.mjs';
import { REST_ROUTES } from './fixtures/roles/rest.mjs';
import { WORK_ROUTES } from './fixtures/roles/work.mjs';
import { REACHABLE_ROUTES, REACHABLE_TOOLS } from './fixtures/token-reach.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { Route } from './fixtures/roles/types.d.ts' */

const ORIGIN = 'https://hive.example';

const REFUSED = /no token can change people, groups or how somebody signs in/;

/** @type {Record<string, Route>} */
const ROUTES = { ...WORK_ROUTES, ...ADMIN_ROUTES, ...REST_ROUTES };

/** What writes a person, a group, an identity, an invite or a passkey. */
const WRITES = /** @type {const} */ ({
  // An old role token that becomes a person's is a new way in for them.
  tokenConversion: ['convert'],
  people: [
    'create',
    'update',
    'remove',
    'link',
    'unlink',
    'createLinkCode',
    'redeemLinkCode',
    'learnIdentityName',
  ],
  groups: ['create', 'update', 'remove'],
  webSessions: [
    'createSetupCode',
    'completeSetup',
    'createInvite',
    'inviteFor',
    'revokeInvite',
    'updateWizard',
    'addCredential',
    'addFirstPasskey',
    'addPasskeyFor',
    'updateCredential',
    'removeCredential',
  ],
});

/** What writes a person's own Git accounts and names. */
const OWN_GIT = /** @type {const} */ ([
  'createAccount',
  'updateAccount',
  'refreshCliSecret',
  'recordAccountCheck',
  'removeProfile',
  'addName',
  'makeDefault',
  'disconnect',
]);

/** @type {TestDaemon} */
let d;

/** The full-power token of an owner. */
let token = '';

/** Ids of what the probes act on. */
const ids = {
  owner: '',
  other: '',
  group: '',
  invite: '',
  passkey: 'cred-o',
  old: '',
  desk: '',
};

/** @type {string[]} */
const written = [];

/** The bot's, which a new server for it must be given again. */
const secrets = { botToken: '123:abc' };

/**
 * Requests that reach a write when somebody who may sends them: the path and
 * body of each route that is marked.
 *
 * @returns {Record<string, { path: string, body?: unknown }>} By route
 */
const probes = () => {
  const person = `/api/v1/people/${ids.other}`;
  const identity = { platform: 'telegram', id: '4242' };

  return {
    'POST /api/v1/people': {
      path: '/api/v1/people',
      body: { name: 'Mallory', roles: ['owner'] },
    },
    'PATCH /api/v1/people/:id': { path: person, body: { roles: ['owner'] } },
    'DELETE /api/v1/people/:id': { path: person },
    'DELETE /api/v1/people/:id/git/:item': { path: `${person}/git/x0` },
    'DELETE /api/v1/people/:id/git-links/:item': {
      path: `${person}/git-links/x0`,
    },
    'POST /api/v1/auth/profile/git/links': {
      path: '/api/v1/auth/profile/git/links',
      body: { host: 'github.com' },
    },
    'POST /api/v1/auth/profile/git/links/finish': {
      path: '/api/v1/auth/profile/git/links/finish',
      body: { code: 'x', state: `vgs_${'a'.repeat(43)}` },
    },
    'DELETE /api/v1/auth/profile/git/links/:id': {
      path: '/api/v1/auth/profile/git/links/x0',
    },
    'POST /api/v1/people/:id/identities': {
      path: `${person}/identities`,
      body: identity,
    },
    'DELETE /api/v1/people/:id/identities/:platform/:platformId': {
      path: `${person}/identities/telegram/1111`,
    },
    'POST /api/v1/people/:id/link-code': {
      path: `${person}/link-code`,
      body: {},
    },
    'POST /api/v1/people/identity-names': {
      path: '/api/v1/people/identity-names',
      body: {},
    },
    'PUT /api/v1/people/:id/groups': {
      path: `${person}/groups`,
      body: { project: null, groups: ['owner'] },
    },
    'POST /api/v1/backups/:id/restore/credentials': {
      path: '/api/v1/backups/x0/restore/credentials',
      body: {},
    },
    'POST /api/v1/backups/:id/restore': {
      path: '/api/v1/backups/x0/restore',
      body: {},
    },
    'POST /api/v1/backups/upload': { path: '/api/v1/backups/upload' },
    'POST /api/v1/groups': {
      path: '/api/v1/groups',
      body: { name: 'Intruders', permissions: ['manage'] },
    },
    'PATCH /api/v1/groups/:id': {
      path: `/api/v1/groups/${ids.group}`,
      body: { permissions: ['manage'] },
    },
    'DELETE /api/v1/groups/:id': { path: `/api/v1/groups/${ids.group}` },
    'POST /api/v1/auth/invites': {
      path: '/api/v1/auth/invites',
      body: { person: ids.other },
    },
    'DELETE /api/v1/auth/invites/:id': {
      path: `/api/v1/auth/invites/${ids.invite}`,
    },
    'PATCH /api/v1/auth/passkeys/:id': {
      path: `/api/v1/auth/passkeys/${ids.passkey}`,
      body: { person: ids.other },
    },
    'DELETE /api/v1/auth/passkeys/:id': {
      path: `/api/v1/auth/passkeys/${ids.passkey}`,
    },
    'POST /api/v1/auth/register/options': {
      path: '/api/v1/auth/register/options',
      body: {},
    },
    'POST /api/v1/auth/register/verify': {
      path: '/api/v1/auth/register/verify',
      body: {},
    },
    'POST /api/v1/auth/setup-code': { path: '/api/v1/auth/setup-code' },
    'POST /api/v1/tokens/:id/allow': {
      path: `/api/v1/tokens/${ids.old}/allow`,
      body: { address: '192.0.2.1' },
    },
    'POST /api/v1/tokens/:id/convert': {
      path: `/api/v1/tokens/${ids.old}/convert`,
      body: {},
    },
    'PATCH /api/v1/tokens/:id': {
      path: `/api/v1/tokens/${ids.old}`,
      body: { access: ['jobs:read'] },
    },
    'POST /api/v1/auth/wizard': {
      path: '/api/v1/auth/wizard',
      body: { action: 'reopen' },
    },
  };
};

/** @returns {string[]} Every route that changes something */
const mutating = () =>
  d.daemon.server.routes.flatMap(({ method, url }) =>
    method
      .filter(one => !['GET', 'HEAD', 'OPTIONS'].includes(one))
      .map(one => `${one} ${url}`)
  );

/** @returns {string[]} The routes marked as refusing tokens */
const marked = () =>
  d.daemon.server.routes
    .filter(route => route.noToken)
    .flatMap(({ method, url }) => method.map(one => `${one} ${url}`));

let host = 0;

/**
 * Sends a request from its own address, so no rate limit is shared.
 *
 * @param {string} key - The route, as `METHOD /pattern`
 * @param {{ path: string, body?: unknown }} probe - What to send
 * @param {Record<string, string>} headers - Who sends it
 * @param {string} [from] - One address for several
 * @returns {Promise<{ statusCode: number, body: string }>} The answer
 */
const send = async (key, { path, body }, headers, from) => {
  const [method = ''] = key.split(' ');
  host += 1;

  return d.daemon.server.app.inject({
    method: /** @type {any} */ (method),
    url: path,
    remoteAddress: from ?? `10.0.${host >> 8}.${host & 255}`,
    headers: {
      ...headers,
      ...(body !== undefined && { 'content-type': 'application/json' }),
    },
    ...(body !== undefined && { payload: /** @type {object} */ (body) }),
  });
};

/** @returns {Record<string, string>} The token's header */
const bearer = () => ({ authorization: `Bearer ${token}` });

/**
 * @param {string} key - A route that is not marked
 * @returns {{ path: string, body?: unknown }} Something to send it
 */
const anyProbe = key => {
  const [method = '', url = ''] = key.split(' ');
  const route = ROUTES[key];
  const things = { job: 'x0', approval: 'x0', request: 'x0' };
  const own = typeof route === 'object' ? route : undefined;
  const path =
    own?.path?.('alpha', things) ??
    url.replaceAll(/:[A-Za-z]+/g, 'x0').replaceAll('*', 'x0');

  return {
    path,
    ...(method !== 'DELETE' && {
      body: own?.body?.('alpha', things) ?? {},
    }),
  };
};

/**
 * Notes the calls of some writes, which still happen.
 *
 * @param {any} target - What has them
 * @param {string} service - Its name
 * @param {readonly string[]} methods - Their names
 * @returns {any} The target
 */
const note = (target, service, methods) => {
  for (const method of methods) {
    const real = target[method];

    mock.method(
      target,
      method,
      /**
       * @param {unknown[]} args - The call
       * @returns {unknown} What the write returns
       */
      (...args) => {
        written.push(`${service}.${method}`);

        return real(...args);
      }
    );
  }

  return target;
};

/** Watches every write of who the people are. */
const watch = () => {
  const { git } = /** @type {any} */ (d.services);
  const of = git.of;

  for (const [service, methods] of Object.entries(WRITES)) {
    note(/** @type {any} */ (d.services)[service], service, methods);
  }

  mock.method(git, 'of', (/** @type {string} */ personId) =>
    note(of(personId), 'git.of', OWN_GIT)
  );
};

before(async () => {
  d = await startTestDaemon({ modules: routeModules() });
  const { people, groups, webSessions, tokens } = d.services;

  await d.services.settings.update('dashboard', { origins: [ORIGIN] });
  await d.services.settings.update('messaging', {
    channels: [{ id: 'bot', platform: 'telegram', secrets }],
  });
  await createProject(d.services, 'alpha');
  ({ id: ids.owner } = await people.create({
    name: 'Olive',
    roles: ['owner'],
  }));
  ({ id: ids.other } = await people.create({
    name: 'Bob',
    identities: { telegram: ['1111'] },
  }));
  ({ id: ids.group } = await groups.create({
    name: 'Reviewers',
    permissions: ['approve'],
  }));
  await webSessions.addCredential({
    id: ids.passkey,
    userLabel: 'laptop',
    personId: ids.owner,
    publicKey: new Uint8Array([1]),
  });
  const invite = await webSessions.inviteFor({
    person: ids.other,
    label: 'phone',
    ttlMs: 3_600_000,
    by: ids.owner,
  });
  ids.invite = invite.idHash;
  ({ id: ids.desk, token } = await tokens.createFor({
    personId: ids.owner,
    label: 'desk',
    permissions: [...TOKEN_PERMISSIONS],
  }));
  ({ id: ids.old } = await tokens.create({ label: 'script', role: 'admin' }));
  await withStore(d, store =>
    store.run('UPDATE api_tokens SET retired = 1 WHERE id = ?', [ids.old])
  );
  watch();
});

after(async () => {
  mock.restoreAll();
  await d.stop();
});

describe('what no token changes', () => {
  it('marks these routes, and the reference says the same', () => {
    const expected = Object.keys(probes()).toSorted();
    const documented = OPERATIONS.filter(op => op.noToken).map(
      op => `${op.method} ${op.path}`
    );

    assert.deepEqual(marked().toSorted(), expected);
    assert.deepEqual(documented.toSorted(), expected);
  });

  it('lists every other changing route and tool as one a token may reach', () => {
    const others = mutating().filter(key => !marked().includes(key));
    const tools = TOOLS.map(tool => tool.name);

    assert.deepEqual(others.toSorted(), REACHABLE_ROUTES.toSorted());
    assert.deepEqual(tools.toSorted(), REACHABLE_TOOLS.toSorted());
  });

  it("refuses an owner's full-power token on each, before anything is written", async () => {
    for (const [key, probe] of Object.entries(probes())) {
      const response = await send(key, probe, bearer());

      assert.equal(response.statusCode, 403, `${key} ${response.body}`);
      assert.match(response.body, REFUSED, key);
    }

    assert.deepEqual(written, []);
  });

  it('writes nothing of them through any other route', async () => {
    const skipped = new Set(marked());

    for (const key of mutating()) {
      const route = ROUTES[key];

      // Those would start work when let in; none of them is about people.
      if (
        skipped.has(key) ||
        (typeof route === 'object' && route.refusedOnly)
      ) {
        continue;
      }

      await send(key, anyProbe(key), bearer());
      assert.deepEqual(written, [], `${key} wrote`);
    }
  });

  it('writes nothing of them through any MCP tool', async () => {
    const client = await connect(d.url, token);

    for (const { name } of TOOLS) {
      await callTool(client, name, {});
      assert.deepEqual(written, [], `${name} wrote`);
    }

    await client.close();
  });

  it('has no MCP tool that calls such a write, whatever it is given', async () => {
    const folder = join(import.meta.dirname, '../../mcp/tools');
    const calls = new RegExp(
      Object.entries(WRITES)
        .map(
          ([service, methods]) => `\\b${service}\\.(${methods.join('|')})\\(`
        )
        .join('|')
    );
    const files = await readdir(folder);

    for (const file of files) {
      const source = await readFile(join(folder, file), 'utf8');

      assert.doesNotMatch(source, calls, file);
    }
  });

  it('reaches each write with the same requests when a person sends them', async () => {
    const reached = [];

    // Removals last, so what the others act on is still there.
    const entries = Object.entries(probes()).toSorted(
      ([first], [second]) =>
        Number(first.startsWith('DELETE')) - Number(second.startsWith('DELETE'))
    );

    for (const [key, probe] of entries) {
      const { sessionId } = await d.services.webSessions.create({
        credentialId: ids.passkey,
        ttlMs: 3_600_000,
      });
      const earlier = written.length;

      await send(key, probe, {
        ...webHeaders(d.services, sessionId),
        origin: ORIGIN,
      });

      if (written.length > earlier) {
        reached.push(key);
      }
    }

    // The others need a bot, a ceremony or a Git account of the person.
    assert.ok(reached.length >= 14, `only ${reached.join(', ')}`);
  });
});

describe('settings that decide who signs in', () => {
  const origins = { origins: ['https://evil.example'] };
  const moved = {
    options: { apiRoot: 'https://evil.example' },
    secrets: { botToken: '456:def' },
  };
  const channels = [{ id: 'bot', platform: 'telegram', ...moved }];

  for (const [method, path, body] of /** @type {const} */ ([
    ['PATCH', '/api/v1/settings/dashboard', origins],
    ['PATCH', '/api/v1/settings/dashboard', { rpId: 'evil.example' }],
    ['PATCH', '/api/v1/settings/dashboard', { sessionTtlHours: 8000 }],
    ['PUT', '/api/v1/settings/instance', { publicUrl: 'https://e.example' }],
    ['PATCH', '/api/v1/settings', { dashboard: origins }],
    [
      'PATCH',
      '/api/v1/settings/instance',
      { gitLinkApps: { 'git.example.com': 'another-app' } },
    ],
    ['PATCH', '/api/v1/settings/messaging', { channels }],
    ['PATCH', '/api/v1/messaging/channels/bot', moved],
  ])) {
    it(`refuses a token ${method} ${path} with ${JSON.stringify(body)}`, async () => {
      const response = await send(method, { path, body }, bearer());

      assert.equal(response.statusCode, 403, response.body);
      assert.match(response.body, REFUSED);
    });
  }

  it('leaves it the other settings', async () => {
    // From where its person allowed it: these run programs or guard something,
    // and so many refusals before would hold it.
    await withStore(d, store =>
      allowToken(store, String(ids.desk), '127.0.0.1', Date.now())
    );

    for (const [method, path, body] of /** @type {const} */ ([
      ['PATCH', '/api/v1/settings/instance', { name: 'hive' }],
      ['PATCH', '/api/v1/settings/dashboard', { rpName: 'Hive' }],
      ['PATCH', '/api/v1/messaging/channels/bot', { label: 'Bot' }],
    ])) {
      const probe = { path, body };
      const response = await send(method, probe, bearer(), '127.0.0.1');

      assert.equal(response.statusCode, 200, `${path} ${response.body}`);
    }
  });
});
