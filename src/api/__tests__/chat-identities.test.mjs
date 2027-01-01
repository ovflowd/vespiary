import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { startTestDaemon } from '#test/daemon.mjs';
import { call, connect, ok } from '#test/mcp-client.mjs';
import { routeModules } from '#test/route-modules.mjs';

import { testSession } from '../auth/__tests__/session-case.mjs';
import { OPERATIONS } from '../openapi/operations/index.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

/** The accounts people write from, and the number a channel is linked to. */
const PHONE = '4915112345678';
const TELEGRAM = '987654321';
const LINKED = '4915187654321';
const SESSION = 'sender-session-mark';
const ACCOUNT = 'sender-account-mark';
const MARKS = [PHONE, TELEGRAM, LINKED, SESSION, ACCOUNT];

/** An old WhatsApp group id names the number of whoever made it. */
const GROUP = `${PHONE}-1400000000@g.us`;

/** @type {TestDaemon} */
let d;

/** @type {Record<string, Record<string, string>>} */
const callers = {};

/** @type {Record<string, string>} */
const tokens = {};

/** @type {Record<string, string>} */
const people = {};

const ids = { group: '', dm: '' };

/**
 * @param {string} who - The caller
 * @param {string} path - Under /api/v1
 * @returns {Promise<{ status: number, text: string, body: any }>} The answer
 */
const read = async (who, path) => {
  const response = await d.httpFetch(`/api/v1${path}`, {
    headers: callers[who],
  });
  const text = await response.text();

  return { status: response.status, text, body: JSON.parse(text) };
};

/**
 * @param {string} who - The caller
 * @returns {Promise<string>} The stored events as its stream replays them
 */
const streamed = async who => {
  const response = await d.httpFetch('/api/v1/events?since=0', {
    headers: callers[who],
  });
  const reader = /** @type {ReadableStream<Uint8Array>} */ (
    response.body
  ).getReader();
  const decoder = new TextDecoder();
  let text = '';

  while (!text.includes('test-end') || !text.endsWith('\n\n')) {
    const { value, done } = await reader.read();

    if (done) {
      break;
    }

    text += decoder.decode(value, { stream: true });
  }

  await reader.cancel();

  return text;
};

/**
 * @param {string} text - What a caller was answered
 * @param {string} message - Which answer
 */
const saysNobody = (text, message) => {
  for (const mark of MARKS) {
    assert.ok(!text.includes(mark), `${message} says ${mark}`);
  }
};

/**
 * @param {string} name - Their name
 * @param {any} person - Their roles or groups, and identities
 * @returns {Promise<void>}
 */
const addPerson = async (name, person) => {
  const { id } = await d.services.people.create({ name, ...person });
  const session = await testSession(d.services, {
    credentialId: `cred-${name}`,
    personId: id,
    userLabel: name,
  });
  people[name] = id;
  callers[name] = { ...session.headers, origin: d.url };
};

before(async () => {
  d = await startTestDaemon({ modules: routeModules() });
  await d.services.settings.update('dashboard', { origins: [d.url] });
  await addPerson('Olga', { roles: ['owner'] });
  await addPerson('Vera', {
    roles: ['member'],
    identities: { whatsapp: [PHONE], telegram: [TELEGRAM] },
  });
  await addPerson('Otis', { roles: ['observer'] });
  await addPerson('Mara', { groups: [{ group: 'admin', projects: null }] });

  for (const role of /** @type {const} */ ([
    'admin',
    'orchestrator',
    'observer',
    'operator',
  ])) {
    const { token } = await d.services.tokens.create({ label: role, role });
    tokens[role] = token;
    callers[role] = { authorization: `Bearer ${token}` };
  }

  for (const [name, permissions] of /** @type {const} */ ([
    ['Otis', ['ask']],
    ['Mara', ['ask', 'request', 'manage']],
  ])) {
    const { token } = await d.services.tokens.createFor({
      personId: String(people[name]),
      label: `${name} client`,
      permissions: [...permissions],
    });
    tokens[`${name}Token`] = token;
    callers[`${name}Token`] = { authorization: `Bearer ${token}` };
  }

  await d.services.settings.update(
    'messaging',
    { channels: [{ id: 'wa', platform: 'whatsapp', group: GROUP }] },
    { by: 'test' }
  );

  for (const [name, chatKind, chatId] of /** @type {const} */ ([
    ['group', 'group', GROUP],
    ['dm', 'dm', TELEGRAM],
  ])) {
    const { id } = await d.services.requests.post({
      text: `${name} question`,
      source: 'chat',
      channelId: 'wa',
      chatKind,
      chatId,
      personId: people.Vera,
      sessionId: SESSION,
      accountRef: ACCOUNT,
      fromLabel: 'Vera via WhatsApp',
    });
    await d.services.requests.reply(id, 'soon', { by: 'orchestrator' });
    // As written before events left the chat out.
    await d.services.eventsLog.append('request.replied', {
      subject: { kind: 'request', id },
      data: { requestId: id, by: 'orchestrator', chatKind, chatId },
    });
    ids[name] = id;
  }

  await d.services.eventsLog.append('messaging.inbound', {
    subject: { kind: 'channel', id: 'wa' },
    data: {
      channelId: 'wa',
      platform: 'telegram',
      messageId: `${TELEGRAM}:17`,
      handledAs: 'request',
    },
  });
  await d.services.eventsLog.append('messaging.status', {
    subject: { kind: 'channel', id: 'wa' },
    data: {
      channelId: 'wa',
      platform: 'whatsapp',
      status: 'connected',
      account: LINKED,
    },
  });
  await d.services.eventsLog.append('node.joined', {
    data: { name: 'test-end' },
  });

  for (const [action, data] of /** @type {const} */ ([
    ['person.link', { platform: 'telegram', id: TELEGRAM }],
    ['person.link', { channelId: 'wa', platformId: PHONE }],
    ['person.create', { identities: { whatsapp: [PHONE] } }],
  ])) {
    await d.services.audit.record({
      actor: 'test',
      via: 'web',
      action,
      target: people.Vera,
      data,
    });
  }
});

after(async () => {
  await d.stop();
});

const others = [
  'Otis',
  'OtisToken',
  'Mara',
  'MaraToken',
  'observer',
  'operator',
];

describe('whose chat account a request came from', () => {
  it('is left out of requests for those who do not answer', async () => {
    for (const who of others) {
      const list = await read(who, '/requests');
      assert.equal(list.body.requests[0].id, ids.group, who);
      assert.equal(list.body.requests[0].chatId, null, who);
      saysNobody(list.text, `${who} list`);
      const one = await read(who, `/requests/${ids.group}`);
      assert.equal(one.status, 200);
      saysNobody(one.text, `${who} request`);
    }
  });

  it('stays for owners, the orchestrator and the sender', async () => {
    for (const who of ['Olga', 'admin', 'orchestrator', 'Vera']) {
      // A private chat opens to its sender and the orchestrator alone.
      const own = who === 'orchestrator' || who === 'Vera';
      for (const id of own ? [ids.group, ids.dm] : [ids.group]) {
        const { body } = await read(who, `/requests/${id}`);
        assert.equal(body.chatId, id === ids.dm ? TELEGRAM : GROUP, who);
        assert.equal(body.sessionId, SESSION, who);
        assert.equal(body.accountRef, ACCOUNT, who);
      }
    }
  });

  it('is told over no other read to those who are no owner', async () => {
    const reads = OPERATIONS.filter(
      op =>
        op.method === 'GET' &&
        !op.path.startsWith('/api/docs') &&
        !op.path.endsWith('/events') &&
        !op.path.endsWith('/stream') &&
        d.daemon.server.routes.some(route => route.url === op.path)
    );
    let host = 0;
    const found = [];

    for (const who of [...others, 'orchestrator']) {
      for (const { path } of reads) {
        // The orchestrator answers requests, so it reads where they came from.
        if (who === 'orchestrator' && path.includes('/requests')) {
          continue;
        }

        const response = await d.daemon.server.app.inject({
          method: 'GET',
          url:
            path.replaceAll(
              /:\w+/g,
              path.includes('/requests/') ? ids.group : 'wa'
            ) + (path.endsWith('/logs') ? '?limit=200&minLevel=debug' : ''),
          headers: callers[who],
          remoteAddress: `198.51.100.${(++host % 250) + 1}`,
        });
        const marks = MARKS.filter(mark => response.body.includes(mark));

        if (marks.length > 0) {
          found.push(`${who} ${path} ${marks.join()}`);
        }
      }

      const stream = await streamed(who);
      assert.match(stream, /request\.replied/, who);
      saysNobody(stream, `${who} stream`);
    }

    assert.deepEqual(found, []);
  });

  it('is left out of the audit log a manager reads and follows', async () => {
    const page = await read('Mara', '/audit');
    assert.equal(page.status, 200);
    assert.match(page.text, /person\.link/);
    saysNobody(page.text, 'audit');

    const response = await d.httpFetch('/api/v1/audit/stream', {
      headers: callers.Mara,
    });
    assert.equal(response.status, 200);
    const reader = /** @type {ReadableStream<Uint8Array>} */ (
      response.body
    ).getReader();
    await d.services.audit.record({
      actor: 'test',
      via: 'web',
      action: 'person.unlink',
      target: people.Vera,
      data: { platform: 'whatsapp', id: PHONE },
    });
    const decoder = new TextDecoder();
    let text = '';

    while (!text.includes('person.unlink')) {
      const { value, done } = await reader.read();
      assert.ok(!done);
      text += decoder.decode(value, { stream: true });
    }

    await reader.cancel();
    saysNobody(text, 'audit stream');
  });

  it('keeps a group id a manager saves back as shown', async () => {
    const shown = await read('Mara', '/settings/messaging');
    assert.ok(!shown.text.includes(PHONE));

    const response = await d.httpFetch('/api/v1/settings/messaging', {
      method: 'PUT',
      headers: { ...callers.Mara, 'content-type': 'application/json' },
      body: JSON.stringify(shown.body.value),
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    saysNobody(text, 'saved settings');
    const saved = await d.services.settings.get('messaging');
    assert.equal(saved.channels[0]?.group, GROUP);
  });

  it('cannot be confirmed by searching the log', async () => {
    for (const who of [...others, 'orchestrator']) {
      for (const mark of [PHONE, TELEGRAM, LINKED]) {
        const { body } = await read(who, `/logs?minLevel=debug&q=${mark}`);
        assert.deepEqual(body.entries, [], `${who} ${mark}`);
      }
    }
  });

  it('is still read by owners in the logs, audit and channels', async () => {
    for (const path of [
      '/events/recent?limit=100',
      '/logs?limit=200&minLevel=debug',
      '/audit',
      '/messaging/channels',
      '/settings',
    ]) {
      const { text } = await read('Olga', path);
      assert.ok(text.includes(PHONE) || text.includes(LINKED), path);
    }
  });

  it('is not written into new reply events', async () => {
    const events = await d.services.eventsLog.list({
      types: ['request.replied'],
    });
    const fresh = events.filter(event => event.data.replyId);
    assert.equal(fresh.length, 2);
    assert.ok(fresh.every(event => !Object.hasOwn(event.data, 'chatId')));
  });

  it('is left out over MCP', async t => {
    for (const role of [
      'observer',
      'operator',
      'OtisToken',
      'MaraToken',
      'orchestrator',
      'admin',
    ]) {
      const client = await connect(d.url, tokens[role]);
      t.after(() => client.close());
      const open = await ok(client, 'list_requests');
      const all = await ok(client, 'list_requests', { open_only: false });
      const one = await ok(client, 'get_replies', { id: ids.group });
      const answers = [open, all, one];
      const text = JSON.stringify(answers);

      if (role === 'orchestrator' || role === 'admin') {
        assert.ok(text.includes(PHONE), `${role} answers there`);
      } else {
        saysNobody(text, role);
      }

      const { tools } = await client.listTools();

      for (const tool of tools) {
        if (
          tool.name !== 'list_requests' &&
          tool.annotations?.readOnlyHint &&
          !tool.inputSchema.required?.length &&
          role !== 'admin'
        ) {
          const answer = await call(client, tool.name, {});
          saysNobody(JSON.stringify(answer), `${role} ${tool.name}`);
        }
      }
    }
  });

  it('is left out of a closed or reopened request', async t => {
    const client = await connect(d.url, tokens.operator);
    t.after(() => client.close());
    const closed = await ok(client, 'request_close', { id: ids.group });
    saysNobody(JSON.stringify(closed), 'request_close');
  });
});
