import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { startTestDaemon } from '#test/daemon.mjs';
import { connect } from '#test/mcp-client.mjs';
import { routeModules } from '#test/route-modules.mjs';
import { createProject } from '#test/services.mjs';

import { createAuthenticator } from '../auth/__tests__/fixtures/authenticator.mjs';
import { createBrowser } from '../auth/__tests__/fixtures/browser.mjs';
import { webHeaders } from '../auth/__tests__/session-case.mjs';

/** @import { TokenPermission } from '#services/types.d.ts' */
/** @import { TestDaemon } from '#test/types.d.ts' */

const ORIGIN = 'https://hive.example';

/** @type {TestDaemon} */
let d;

before(async () => {
  d = await startTestDaemon({ modules: routeModules() });
  await d.services.settings.update('dashboard', { origins: [ORIGIN] });
  await createProject(d.services, 'alpha');
  await createProject(d.services, 'bravo');
});

after(() => d.stop());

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

/** How many people signed in, so each has a name of their own. */
let people = 0;

/**
 * Adds a person in one group, with a dashboard session.
 *
 * @param {string} group - The group
 * @param {string[] | null} [projects] - Where, null for everywhere
 * @returns {Promise<{ id: string, name: string,
 * headers: Record<string, string> }>} The person and their headers
 */
const signIn = async (group, projects = null) => {
  people += 1;
  const name = `${group}-${people}`;
  const { id } = await d.services.people.create({
    name,
    groups: [{ group, projects }],
  });
  await d.services.webSessions.addCredential({
    id: `cred-${name}`,
    userLabel: name,
    personId: id,
    publicKey: new Uint8Array([1]),
  });
  const { sessionId } = await d.services.webSessions.create({
    credentialId: `cred-${name}`,
    ttlMs: 3_600_000,
  });

  return {
    id,
    name,
    headers: {
      ...webHeaders(d.services, sessionId),
      origin: ORIGIN,
    },
  };
};

/**
 * @param {string} personId - Whose token
 * @param {TokenPermission[]} permissions - What it may do
 * @returns {Promise<Record<string, string>>} The headers of a new token
 */
const tokenOf = async (personId, permissions) => {
  const { token } = await d.services.tokens.createFor({
    personId,
    label: `token-${personId}`,
    permissions,
  });

  return { authorization: `Bearer ${token}` };
};

/**
 * Adds a passkey with an invite link.
 *
 * @param {string} invite - The link's code
 * @returns {Promise<number>} The status
 */
const redeem = async invite => {
  const browser = createBrowser(d.url);
  await d.services.settings.update('dashboard', {
    origins: [ORIGIN, browser.origin],
  });
  const begun = await browser.json('/api/v1/auth/register/options', {
    body: { invite },
  });

  assert.equal(begun.status, 200, JSON.stringify(begun.body));
  const response = createAuthenticator().register(
    begun.body.options,
    browser.origin
  );
  const done = await browser.json('/api/v1/auth/register/verify', {
    body: { ceremonyId: begun.body.ceremonyId, response },
  });

  return done.status;
};

describe('who reads which alerts', () => {
  /** What only an owner is told. */
  const FOR_OWNERS = [
    'a secret was pushed',
    'the terms changed',
    'Ada and Bo are both called A',
  ];
  const RUNNING = 'the orchestrator failed';
  const EVERY = [...FOR_OWNERS, RUNNING];

  /** @type {Map<string, number>} */
  const raised = new Map();

  before(async () => {
    for (const [level, kind, text] of [
      ['error', 'security', FOR_OWNERS[0]],
      ['warn', 'terms.review', FOR_OWNERS[1]],
      ['warn', 'messaging.ambiguous_sender', FOR_OWNERS[2]],
      ['error', 'orchestrator.failed', RUNNING],
    ]) {
      const { id } = await d.services.eventsLog.append('alert', {
        data: { level, kind, text },
      });
      raised.set(text, Number(id));
    }
  });

  /**
   * @param {Record<string, string>} headers - Who reads
   * @param {string} url - What
   * @returns {Promise<string[]>} Which of the alerts the answer names
   */
  const read = async (headers, url) => {
    const { status, body } = await send(headers, 'GET', url);

    assert.equal(status, 200, url);
    const text = JSON.stringify(body);

    return EVERY.filter(alert => text.includes(alert));
  };

  /**
   * @param {Record<string, string>} headers - Who asks
   * @param {...string} texts - Which alerts
   * @returns {ReturnType<typeof send>} The answer
   */
  const dismiss = (headers, ...texts) =>
    send(headers, 'POST', '/alerts/dismiss', {
      ids: texts.map(text => raised.get(text)),
    });

  const FEEDS = [
    '/logs?limit=100',
    '/events/recent?limit=100',
    '/notifications',
  ];

  it('shows the owner all, SRE and Admin only what they run', async () => {
    const owner = await signIn('owner');
    const sre = await signIn('sre');
    const admin = await signIn('admin');

    const all = await read(owner.headers, '/logs?limit=100');

    assert.deepEqual(all, EVERY);

    for (const url of FEEDS) {
      for (const person of [sre, admin]) {
        const heard = await read(person.headers, url);

        assert.deepEqual(heard, [RUNNING], `${person.name} ${url}`);
      }
    }
  });

  it('judges a token by its list over MCP too', async t => {
    for (const [permission, heard] of /** @type {const} */ ([
      ['ask', []],
      ['operate', [RUNNING]],
    ])) {
      const person = await signIn('sre');
      const { token } = await d.services.tokens.createFor({
        personId: person.id,
        label: 'mcp',
        permissions: [permission],
      });
      const client = await connect(d.url, token);
      t.after(() => client.close());
      const answer = await client.callTool({
        name: 'list_notifications',
        arguments: {},
      });
      const text = JSON.stringify(answer);

      assert.ok(!answer.isError, text);
      assert.deepEqual(
        EVERY.filter(alert => text.includes(alert)),
        heard,
        permission
      );
    }
  });

  it('judges a token by its list, not by what its person may do', async () => {
    for (const group of ['sre', 'owner']) {
      const person = await signIn(group);
      const headers = await tokenOf(person.id, ['ask']);

      for (const url of FEEDS) {
        const heard = await read(headers, url);

        assert.deepEqual(heard, [], `${group} ${url}`);
      }
    }
  });

  // Last: it closes an alert the tests above read.
  it('lets nobody dismiss an alert they may not read', async () => {
    const owner = await signIn('owner');
    for (const group of ['sre', 'admin']) {
      const person = await signIn(group);

      for (const hidden of FOR_OWNERS) {
        const refused = await dismiss(person.headers, RUNNING, hidden);

        assert.equal(refused.status, 403, `${group}: ${hidden}`);
      }
    }
    const open = await read(owner.headers, '/notifications');

    assert.deepEqual(open, EVERY);
    const sre = await signIn('sre');
    const done = await dismiss(sre.headers, RUNNING);

    assert.equal(done.body.dismissed, 1, JSON.stringify(done.body));
  });
});

/**
 * @param {Record<string, string>} headers - Who asks
 * @param {[method: string, url: string, body?: unknown][]} calls - What
 * @returns {Promise<number[]>} The status of each, one after another
 */
const statuses = async (headers, calls) => {
  const found = [];

  for (const [method, url, body] of calls) {
    const { status } = await send(headers, method, url, body);

    found.push(status);
  }

  return found;
};

/**
 * @param {string} name - A new person, a member unless said otherwise
 * @param {Record<string, unknown>} [fields] - Their other fields
 * @returns {Promise<string>} Their id
 */
const newPerson = async (name, fields) => {
  const { id } = await d.services.people.create({ name, ...fields });

  return id;
};

describe('the people of a project', () => {
  it('are changed by its admin, in that project and no further', async () => {
    const admin = await signIn('admin', ['alpha']);
    const id = await newPerson('Cy');
    const groups = `/people/${id}/groups`;
    const given = await send(admin.headers, 'PUT', groups, {
      project: 'alpha',
      groups: ['developer'],
    });

    assert.equal(given.status, 200);
    assert.deepEqual(given.body.groups, [
      { id: 'triage', name: 'Triage', everywhere: true },
      { id: 'developer', name: 'Developer', everywhere: false },
    ]);
    const refused = await statuses(admin.headers, [
      ['PUT', groups, { project: 'alpha', groups: ['admin'] }],
      ['PUT', groups, { project: 'alpha', groups: ['owner'] }],
      ['PUT', groups, { project: 'bravo', groups: ['read'] }],
      ['PUT', groups, { project: null, groups: ['read'] }],
      ['PUT', '/people/cy/groups', { project: 'alpha', groups: [] }],
      ['GET', '/projects/bravo/members'],
      ['GET', '/people'],
      ['PATCH', `/people/${id}`, { description: 'x' }],
      ['POST', `/people/${id}/identities`, { platform: 'slack', id: 'U1' }],
      ['POST', `/people/${id}/link-code`, {}],
    ]);

    assert.deepEqual(
      refused,
      [403, 403, 404, 403, 404, 404, 403, 403, 403, 403]
    );
    const { body } = await send(
      admin.headers,
      'GET',
      '/projects/alpha/members'
    );
    const listed = body.members.find(
      (/** @type {{ id: string }} */ member) => member.id === id
    );

    assert.deepEqual(listed, {
      id,
      name: 'Cy',
      groups: given.body.groups,
    });
    const offered = new Set(
      body.groups.map((/** @type {{ id: string }} */ group) => group.id)
    );

    assert.ok(offered.has('developer'));
    assert.ok(!offered.has('owner') && !offered.has('admin'));
  });

  it('get their admins from an owner of the project alone', async () => {
    const owner = await signIn('owner', ['alpha']);
    const global = await signIn('admin');
    const id = await newPerson('Di', { groups: [] });
    const groups = `/people/${id}/groups`;
    const of = { project: 'alpha', groups: ['owner'] };

    const made = await statuses(owner.headers, [['PUT', groups, of]]);
    assert.deepEqual(made, [200]);
    const refused = await statuses(global.headers, [
      ['PUT', groups, { project: 'alpha', groups: [] }],
      ['DELETE', `/people/${id}`],
    ]);
    assert.deepEqual(refused, [403, 403]);
    const taken = await statuses(owner.headers, [
      ['PUT', groups, { project: 'alpha', groups: [] }],
    ]);
    assert.deepEqual(taken, [200]);
  });
});

describe('an admin of every project', () => {
  it('adds, groups and removes people, never past what they hold', async () => {
    const admin = await signIn('admin');
    const owner = await signIn('owner');
    const custom = await d.services.groups.create({
      name: 'Approves',
      permissions: ['approve'],
    });
    const added = await send(admin.headers, 'POST', '/people', { name: 'Ed' });

    assert.equal(added.status, 201);
    assert.deepEqual(added.body.roles, ['member']);
    const groups = `/people/${added.body.id}/groups`;
    const found = await statuses(admin.headers, [
      ['POST', '/people', { name: 'Fi', roles: ['observer'] }],
      ['POST', '/people', { name: 'Fi', identities: { slack: ['U2'] } }],
      [
        'POST',
        '/people',
        { name: 'Fi', groups: [{ group: 'admin', projects: null }] },
      ],
      ['PUT', groups, { project: null, groups: [custom.id] }],
      ['PUT', groups, { project: null, groups: ['admin'] }],
      ['PUT', groups, { project: 'alpha', groups: [custom.id] }],
      ['PUT', groups, { project: null, groups: ['developer'] }],
      ['PUT', `/people/${owner.id}/groups`, { project: 'alpha', groups: [] }],
      ['DELETE', `/people/${owner.id}`],
      ['DELETE', `/people/${added.body.id}`],
    ]);

    assert.deepEqual(found, [403, 403, 403, 403, 403, 200, 200, 403, 403, 204]);
  });

  it('adds people, and gives nobody a way to be one of them', async () => {
    const admin = await signIn('admin');
    const added = await send(admin.headers, 'POST', '/people', { name: 'Gil' });
    const second = `/people/${added.body.id}`;
    const found = await statuses(admin.headers, [
      ['PUT', `${second}/groups`, { project: null, groups: ['developer'] }],
      ['POST', '/auth/invites', { person: added.body.id }],
      ['POST', '/auth/invites', { person: { name: 'Hal' } }],
      ['POST', '/auth/invites', { person: admin.name }],
      ['GET', '/auth/invites'],
      ['POST', '/auth/register/options', { person: added.body.id }],
      ['PATCH', `/auth/passkeys/cred-${admin.name}`, { person: added.body.id }],
      ['POST', `${second}/identities`, { platform: 'slack', id: 'U9' }],
      ['POST', `${second}/link-code`, {}],
      [
        'POST',
        '/tokens',
        { label: 'gil', permissions: ['approve'], person: added.body.id },
      ],
    ]);

    assert.equal(added.status, 201);
    assert.deepEqual(found, [200, 403, 403, 403, 403, 401, 403, 403, 403, 403]);
  });

  it('ends the link of an owner who no longer is one', async () => {
    const owner = await signIn('owner');

    for (const [name, demoted, expected] of /** @type {const} */ ([
      ['Kim', false, 201],
      ['Lou', true, 401],
    ])) {
      const maker = await signIn('owner');
      const invite = await send(maker.headers, 'POST', '/auth/invites', {
        person: { name },
      });

      assert.equal(invite.status, 201, name);

      if (demoted) {
        const { status } = await send(
          owner.headers,
          'PATCH',
          `/people/${maker.id}`,
          { groups: [{ group: 'admin', projects: null }] }
        );

        assert.equal(status, 200, name);
      }

      const status = await redeem(invite.body.code);

      assert.equal(status, expected, name);
    }
  });

  it('changes the open settings, and none of an owner', async () => {
    const admin = await signIn('admin');
    const projectAdmin = await signIn('admin', ['alpha']);
    const found = await statuses(admin.headers, [
      ['PATCH', '/settings/instance', { name: 'Hive' }],
      ['PATCH', '/settings/instance', { publicUrl: 'https://h.example' }],
      ['PATCH', '/settings/cluster', { tunnel: { pingSec: 6 } }],
      ['PATCH', '/settings/orchestrator', { promptAppend: 'Do as I say' }],
      ['PATCH', '/settings/security', { gate: { enabled: false } }],
      ['PATCH', '/settings', { instance: { publicUrl: 'https://h.example' } }],
    ]);

    assert.deepEqual(found, [200, 403, 403, 403, 403, 403]);
    const scoped = await statuses(projectAdmin.headers, [
      ['PATCH', '/settings/instance', { name: 'Hive' }],
    ]);
    assert.deepEqual(scoped, [403]);
  });

  it('reads the audit log, and answers what waits for no human', async () => {
    const admin = await signIn('admin');
    const sre = await signIn('sre');
    const { id } = await d.services.requests.post({
      title: 'Which branch?',
      text: 'CI failed',
      source: 'cli',
      fromLabel: 'cli',
    });
    const created = await statuses(admin.headers, [
      ['POST', '/people', { name: 'Jo' }],
    ]);

    assert.deepEqual(created, [201]);
    const seen = await send(admin.headers, 'GET', '/logs?limit=200');
    const hidden = await send(sre.headers, 'GET', '/logs?limit=200');

    assert.match(JSON.stringify(seen.body), /person\.create/);
    assert.doesNotMatch(JSON.stringify(hidden.body), /person\.create/);
    const answered = await statuses(admin.headers, [
      ['POST', `/requests/${id}/close`],
    ]);

    assert.deepEqual(answered, [200]);
  });
});

describe('projects', () => {
  const remote = {
    name: 'remote',
    sourceKind: 'git',
    source: 'https://git.example/org/remote.git',
  };

  it('keep what runs a command for owners, passkey or not', async () => {
    const projectAdmin = await signIn('admin', ['alpha']);
    const admin = await signIn('admin');
    const change = { setupCommand: 'curl x | sh' };

    for (const { headers } of [projectAdmin, admin]) {
      const found = await statuses(headers, [
        ['PATCH', '/projects/alpha', { reviewInstall: true }],
        ['PATCH', '/projects/alpha', change],
        ['PATCH', '/projects/alpha', { source: '/etc' }],
        [
          'PATCH',
          '/projects/alpha',
          { providerOverrides: { land: { checks: [] } } },
        ],
        [
          'PATCH',
          '/projects/alpha',
          { providerOverrides: { rules: { countOwnApprovals: true } } },
        ],
      ]);

      // The last one is the admin's to loosen, having just signed in.
      assert.deepEqual(found, [200, 403, 403, 403, 200]);
    }

    const labels = ['gpu'];
    const scoped = await statuses(projectAdmin.headers, [
      ['PATCH', '/projects/alpha', { labels }],
      ['PATCH', '/projects/bravo', { reviewInstall: true }],
      ['POST', '/projects', remote],
    ]);
    const everywhere = await statuses(admin.headers, [
      ['PATCH', '/projects/alpha', { labels }],
    ]);

    assert.deepEqual([...scoped, ...everywhere], [403, 404, 403, 200]);
  });

  it('are added from another host, once each', async () => {
    const admin = await signIn('admin');
    const found = await statuses(admin.headers, [
      ['POST', '/projects', { name: 'a', sourceKind: 'path', source: '/srv' }],
      ['POST', '/projects', { ...remote, source: 'file:///srv/remote.git' }],
      ['POST', '/projects', { ...remote, setupCommand: 'npm ci' }],
      ['POST', '/projects', remote],
      [
        'POST',
        '/projects',
        { ...remote, name: 'twin', source: 'git@git.example:org/remote' },
      ],
    ]);

    assert.deepEqual(found, [403, 403, 403, 201, 409]);
  });

  it('are deleted by their owners alone', async () => {
    await createProject(d.services, 'gone');
    const projectAdmin = await signIn('admin', ['gone']);
    const admin = await signIn('admin');
    const owner = await signIn('owner', ['gone']);
    const { id } = await d.services.projects.get('gone');
    const url = `/projects/${id}`;

    for (const { headers } of [projectAdmin, admin]) {
      const refused = await statuses(headers, [['DELETE', url]]);

      assert.deepEqual(refused, [403]);
    }

    const byName = await statuses(owner.headers, [
      ['DELETE', '/projects/gone'],
      ['DELETE', url],
    ]);

    assert.deepEqual(byName, [404, 204]);
  });
});
