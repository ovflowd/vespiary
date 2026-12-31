import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { readsEveryChat } from '#api/auth/scope/visibility.mjs';
import { inboxOf } from '#services/notifications.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { call, connect, ok } from '#test/mcp-client.mjs';
import { routeModules } from '#test/route-modules.mjs';
import { createProject } from '#test/services.mjs';

import { testSession } from '../auth/__tests__/session-case.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

/** @typedef {(method: string, path: string, body?: unknown) => Promise<{ status: number, body: any }>} Caller */

/** @type {TestDaemon} */
let d;

/** @type {Record<string, { id: string, api: Caller }>} */
const people = {};

/** @type {Record<string, Awaited<ReturnType<typeof connect>>>} */
const mcp = {};

/** @type {Record<string, Caller>} */
const machines = {};

const ids = { dm: '', group: '' };

const SECRET = 'PRIVATE-MARKER';

const callerOf =
  /**
   * @param {Record<string, string>} headers - Who calls
   * @returns {Caller} Their REST caller
   */
  headers => async (method, path, body) => {
    const response = await d.httpFetch(`/api/v1${path}`, {
      method,
      headers: {
        ...headers,
        ...(body !== undefined && { 'content-type': 'application/json' }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const text = await response.text();

    return { status: response.status, body: text ? JSON.parse(text) : null };
  };

/**
 * Adds a person who is signed in.
 *
 * @param {string} name - Their name
 * @param {any} person - Their roles or groups
 * @returns {Promise<void>}
 */
const addPerson = async (name, person) => {
  const { id } = await d.services.people.create({ name, ...person });
  const session = await testSession(d.services, {
    credentialId: `cred-${name}`,
    personId: id,
    userLabel: name,
  });
  people[name] = {
    id,
    api: callerOf({ ...session.headers, origin: d.url }),
  };
};

/**
 * Posts what a person wrote in a chat.
 *
 * @param {string} personId - Who
 * @param {'dm' | 'group'} chatKind - Where
 * @param {string} text - What
 * @returns {Promise<string>} The request id
 */
const chat = async (personId, chatKind, text) => {
  const request = await d.services.requests.post({
    title: `Dashboard ${chatKind} from Vera`,
    text,
    source: 'chat',
    channelId: 'web',
    chatKind,
    chatId: personId,
    personId,
    fromLabel: 'Vera via Dashboard',
  });

  return request.id;
};

before(async () => {
  d = await startTestDaemon({ modules: routeModules() });
  await d.services.settings.update('dashboard', { origins: [d.url] });
  await createProject(d.services, 'demo');
  await addPerson('Olga', { roles: ['owner'] });
  await addPerson('Vera', { roles: ['approver'] });
  await addPerson('Otis', { roles: ['observer'] });
  await addPerson('Mara', { groups: [{ group: 'admin', projects: null }] });

  ids.dm = await chat(people.Vera.id, 'dm', `${SECRET} salary`);
  ids.group = await chat(people.Vera.id, 'group', 'team question');
  await d.services.requests.handOff(ids.dm, 'An owner decides', {
    by: 'orchestrator:main',
  });

  for (const role of /** @type {const} */ ([
    'admin',
    'orchestrator',
    'observer',
    'operator',
    'agent',
  ])) {
    const { token } = await d.services.tokens.create({ label: role, role });
    machines[role] = callerOf({ authorization: `Bearer ${token}` });
    mcp[role] = await connect(d.url, token);
  }
});

after(async () => {
  await Promise.all(Object.values(mcp).map(client => client.close()));
  await d.stop();
});

const others = () => ({
  observer: people.Otis.api,
  admin: people.Mara.api,
  observerToken: machines.observer,
  operatorToken: machines.operator,
});

// Owners know that a private chat waits and read none of it.
const owners = () => ({
  owner: people.Olga.api,
  adminToken: machines.admin,
});

// Who reads it.
const readers = () => ({
  orchestratorToken: machines.orchestrator,
  sender: people.Vera.api,
});

/**
 * @param {Caller} api - The reader
 * @param {string} search - Its filters
 * @returns {Promise<string>} Every page of the log, an entry at a time
 */
const logOf = async (api, search) => {
  const entries = [];
  let page = '';

  do {
    const { status, body } = await api(
      'GET',
      `/logs?limit=1&minLevel=debug${search}${page}`
    );
    assert.equal(status, 200);
    entries.push(...body.entries);
    page = body.next && `&before=${encodeURIComponent(body.next)}`;
  } while (page);

  return JSON.stringify(entries);
};

describe('a private chat request', () => {
  it('is missing from the list, its counts and by id for others', async () => {
    for (const [name, api] of Object.entries(others())) {
      const list = await api('GET', '/requests');
      assert.deepEqual(
        list.body.requests.map((/** @type {any} */ item) => item.id),
        [ids.group],
        name
      );
      assert.equal(list.body.total, 1, name);
      assert.equal(list.body.groups.human, 0, name);
      const one = await api('GET', `/requests/${ids.dm}`);
      assert.equal(one.status, 404, name);
    }
  });

  it('is read by its sender and the orchestrator', async () => {
    for (const [name, api] of Object.entries(readers())) {
      const list = await api('GET', '/requests');
      assert.equal(list.body.total, 2, name);
      const one = await api('GET', `/requests/${ids.dm}`);
      assert.equal(one.status, 200, name);
      assert.ok(one.body.text.includes(SECRET), name);
    }
  });

  it('is not read by an owner or a full-access token', async () => {
    for (const [name, api] of Object.entries(owners())) {
      const list = await api('GET', '/requests');
      assert.equal(list.body.total, 1, name);
      assert.equal(list.body.groups.human, 0, name);
      assert.ok(!JSON.stringify(list.body).includes(SECRET), name);
      const one = await api('GET', `/requests/${ids.dm}`);
      assert.equal(one.status, 404, name);
      for (const path of ['reply', 'close', 'reopen']) {
        const body = path === 'reply' ? { text: 'x' } : undefined;
        const answer = await api('POST', `/requests/${ids.dm}/${path}`, body);
        assert.equal(answer.status, 404, `${name} ${path}`);
      }
      const events = await api('GET', '/events/recent?limit=100');
      assert.ok(!JSON.stringify(events.body).includes(SECRET), name);
      const log = await logOf(api, '');
      assert.ok(!log.includes(SECRET), name);
    }
    for (const open_only of [true, false]) {
      const list = await ok(mcp.admin, 'list_requests', { open_only });
      assert.ok(!list.text.includes(SECRET));
    }
    const one = await call(mcp.admin, 'get_replies', { id: ids.dm });
    assert.match(one.text, /E_NOT_FOUND/);
    const queued = await call(mcp.admin, 'queue_enqueue', {
      project: 'demo',
      title: 'Work',
      prompt: 'p',
      request_id: ids.dm,
    });
    assert.match(queued.text, /E_NOT_FOUND/);
    for (const { tool, args } of [
      { tool: 'request_escalate', args: { id: ids.dm, reason: 'Mine now' } },
      {
        tool: 'decision_request',
        args: {
          work_ref: ids.dm,
          title: 'Mine now?',
          context: 'Mine now',
          options: [
            { label: 'Yes', consequence: 'Goes on' },
            { label: 'No', consequence: 'Stops' },
          ],
        },
      },
    ]) {
      const answer = await call(mcp.admin, tool, args);
      assert.match(answer.text, /E_NOT_FOUND/, tool);
    }
    const stored = await d.services.requests.get(ids.dm);
    assert.equal(stored.approvalRef, null);
  });

  it('is not counted in status for others', async () => {
    for (const [name, api] of Object.entries(others())) {
      const { body } = await api('GET', '/status');
      assert.equal(body.requests.open, 1, name);
      const metrics = await api('GET', '/metrics/overview');
      assert.equal(metrics.body.requestsOpen, 1, name);
    }
    for (const [name, api] of Object.entries(owners())) {
      const { body } = await api('GET', '/status');
      assert.equal(body.requests.open, 2, name);
      // Nobody is asked to answer what they cannot open.
      assert.equal(body.requests.waitingForHuman, 0, name);
    }
  });

  it('is not told in events or notifications to others', async () => {
    for (const [name, api] of Object.entries(others())) {
      const events = await api('GET', '/events/recent?limit=100');
      const text = JSON.stringify(events.body);
      assert.ok(!text.includes(ids.dm), `${name} events`);
      assert.ok(text.includes(ids.group), `${name} events`);
      const inbox = await api('GET', '/notifications');
      assert.ok(!JSON.stringify(inbox.body).includes(ids.dm), `${name} inbox`);
    }
    const events = await people.Olga.api('GET', '/events/recent?limit=100');
    assert.ok(JSON.stringify(events.body).includes(ids.dm));
    // Owners are told that it waits, with no way into it.
    const inbox = await people.Olga.api('GET', '/notifications');
    assert.ok(JSON.stringify(inbox.body).includes('Dashboard dm from Vera'));
    assert.ok(!JSON.stringify(inbox.body).includes(SECRET));
    assert.ok(!JSON.stringify(inbox.body).includes(`/requests/${ids.dm}`));

    for (const { name, told } of [
      { name: 'Mara', told: false },
      { name: 'Olga', told: true },
    ]) {
      const person = await d.services.people.get(people[name].id);
      const digest = await inboxOf(d.services, person, Date.now());
      const text = JSON.stringify(digest);
      assert.equal(text.includes('Dashboard dm from Vera'), told, name);
      assert.ok(!text.includes(SECRET), name);
    }
  });

  it('is not told in the log to others, in any page or search', async () => {
    const searches = [
      '',
      `&q=${SECRET}`,
      `&q=${ids.dm}`,
      `&subject=request:${ids.dm}`,
    ];

    for (const [name, api] of Object.entries(others())) {
      for (const search of searches) {
        const text = await logOf(api, search);
        assert.ok(!text.includes(ids.dm), `${name} ${search}`);
        assert.ok(!text.includes(SECRET), `${name} ${search}`);
      }
      const all = await logOf(api, '');
      assert.ok(all.includes(ids.group), name);
    }
    for (const [name, api] of Object.entries({ ...owners(), ...readers() })) {
      const text = await logOf(api, `&subject=request:${ids.dm}`);
      assert.ok(text.includes(ids.dm), name);
      assert.ok(!text.includes(SECRET), name);
    }
  });

  it('is missing for others over MCP', async () => {
    for (const role of ['observer', 'operator']) {
      for (const open_only of [true, false]) {
        const list = await ok(mcp[role], 'list_requests', { open_only });
        assert.ok(!list.text.includes(SECRET), role);
        assert.equal(list.data.total, 1, role);
      }
      const one = await call(mcp[role], 'get_replies', { id: ids.dm });
      assert.match(one.text, /E_NOT_FOUND/, role);
      const snapshot = await ok(mcp[role], 'get_live_status', {});
      assert.equal(snapshot.data.requests.open, 1, role);
    }
    const agent = await call(mcp.agent, 'get_replies', { id: ids.dm });
    assert.match(agent.text, /E_NOT_FOUND/);
    const own = await ok(mcp.orchestrator, 'list_requests', {
      open_only: false,
    });
    assert.ok(own.text.includes(SECRET));
  });

  it('cannot be answered, closed or reopened by others', async () => {
    for (const path of ['reply', 'close', 'reopen']) {
      const body = path === 'reply' ? { text: 'x' } : undefined;
      const { status, body: answer } = await machines.operator(
        'POST',
        `/requests/${ids.dm}/${path}`,
        body
      );
      assert.ok([403, 404].includes(status), `${path} ${status}`);
      assert.ok(!JSON.stringify(answer).includes(SECRET), path);
    }
    for (const { tool, args } of [
      { tool: 'reply', args: { id: ids.dm, text: 'x' } },
      { tool: 'request_reply', args: { id: ids.dm, text: 'x' } },
      { tool: 'request_close', args: { id: ids.dm } },
    ]) {
      const answer = await call(mcp.operator, tool, args);
      assert.match(answer.text, /E_NOT_FOUND/, tool);
    }
    const queued = await call(mcp.operator, 'queue_enqueue', {
      project: 'demo',
      title: 'Work',
      prompt: 'p',
      request_id: ids.dm,
    });
    assert.match(queued.text, /E_NOT_FOUND/);
    const stored = await d.services.requests.get(ids.dm);
    assert.equal(stored.status, 'open');
    assert.equal(stored.replies?.length, 0);
  });

  it('never waits for a person who cannot open it', async () => {
    // Held for an owner by an earlier version.
    const held = await chat(people.Vera.id, 'dm', 'who decides this');
    await d.services.requests.handOff(held, 'An owner decides', {
      by: 'orchestrator:main',
    });
    await d.services.requests.restoreOwed();
    const restored = await d.services.requests.get(held);
    assert.equal(restored.waitingOn, 'agent');
    assert.match(String(restored.escalationReason), /Only a person/);
  });

  it('keeps the console from whoever may not read it all', async () => {
    for (const [name, api] of Object.entries(owners())) {
      for (const path of ['pane', 'pane/stream']) {
        const answer = await api('GET', `/orchestrator/${path}`);
        assert.equal(answer.status, 403, `${name} ${path}`);
        assert.match(answer.body.error.message, /private chats/, name);
      }
    }
    // Its sender has no private chat of another's to see there.
    const sender = { role: 'admin', personId: people.Vera.id };
    const owner = { role: 'admin', personId: people.Olga.id };
    const mine = await readsEveryChat(d.services, /** @type {any} */ (sender));
    const theirs = await readsEveryChat(d.services, /** @type {any} */ (owner));
    assert.deepEqual([mine, theirs], [true, false]);
  });

  it('counts for the console only chats since its conversation began', async () => {
    const owner = /** @type {any} */ ({
      role: 'admin',
      personId: people.Olga.id,
    });
    /** @param {number} [since] - When the talk in the console began
     * @returns {Promise<boolean>} Whether the owner may watch */
    const watches = since => readsEveryChat(d.services, owner, since);
    const later = Date.now() + 60_000;

    // The private chat is open, so it counts whenever the talk began.
    const open = await watches(later);
    assert.equal(open, false);
    const all = await d.services.requests.listOpen();
    const chats = all.filter(({ chatKind }) => chatKind === 'dm');
    for (const { id } of chats) {
      await d.services.requests.close(String(id), { by: people.Vera.id });
    }
    const written = await watches(0);
    const silent = await watches(later);
    const unknown = await watches();
    assert.deepEqual([written, silent, unknown], [false, true, false]);
    for (const { id } of chats) {
      await d.services.requests.reopen(String(id), { by: people.Vera.id });
    }
  });

  it('leaves what only a person may decide to an owner, unread', async () => {
    const id = await chat(
      people.Vera.id,
      'dm',
      `${SECRET} may I have the password?`
    );
    const posted = await d.services.requests.get(id);
    assert.equal(posted.waitingOn, 'agent');
    assert.match(String(posted.escalationReason), /Only a person may decide/);

    for (const { tool, args } of [
      { tool: 'reply', args: { id, text: 'yes' } },
      { tool: 'request_close', args: { id } },
    ]) {
      const answer = await call(mcp.orchestrator, tool, args);
      assert.match(answer.text, /E_FORBIDDEN|E_CONFLICT/, tool);
    }
    const asked = await ok(mcp.orchestrator, 'request_escalate', {
      id,
      reason: 'Vera asks for a password.',
    });
    const approvals = await people.Olga.api('GET', '/approvals');
    const text = JSON.stringify(approvals.body);
    assert.ok(text.includes('Vera asks for a password.'));
    assert.ok(!text.includes(SECRET));
    assert.ok(asked.data.approval);

    // The owner's note is the only answer the sender can get.
    const { approval } = asked.data;
    await d.services.approvals.decide(approval.ref, {
      by: 'person:olga',
      roles: ['owner'],
      approve: true,
      option: 'Answer in note',
      note: 'Use the vault.',
      via: 'web',
    });
    const thread = await d.services.requests.get(id);
    assert.equal(thread.replies?.at(-1)?.text, 'Use the vault.');

    // Closed by its sender and reopened, it is still not for the orchestrator.
    const again = await chat(people.Vera.id, 'dm', 'may I push?');
    await d.services.requests.close(again, { by: 'test' });
    const reopened = await d.services.requests.reopen(again, { by: 'test' });
    assert.equal(reopened.waitingOn, 'agent');
    const answer = await call(mcp.orchestrator, 'reply', {
      id: again,
      text: 'yes',
    });
    assert.match(answer.text, /E_FORBIDDEN/);
  });
});
