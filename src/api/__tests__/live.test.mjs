import assert from 'node:assert/strict';
import { once } from 'node:events';
import { appendFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { connect, createServer } from 'node:net';
import { PassThrough } from 'node:stream';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { WebSocket } from 'ws';

import { createClusterModule } from '#cluster/index.mjs';
import { streamPane } from '#orchestrator/pane-stream.mjs';
import {
  jobWithOutput,
  refusedUpgrade,
  signIn as startSession,
  startTestDaemon,
} from '#test/daemon.mjs';
import { waitUntil } from '#test/wait.mjs';

import { requireAdmin } from '../auth/guard.mjs';
import {
  EVENT_SCOPE_RECHECK_MS,
  LIVE_FRAME_MAX,
  LIVE_MAX_SOCKETS,
  LIVE_MAX_STREAMS,
  LIVE_MISSED_PONGS,
  LIVE_PATH,
  LIVE_TAIL_BYTES,
  REPLAY_WAIT_MS,
  SESSION_COOKIE,
  SESSION_COOKIE_INSECURE,
  SSE_KEEPALIVE_MS,
} from '../constants.mjs';
import { liveCall } from '../sse.mjs';

/** @import { AddressInfo, Socket } from 'node:net' */
/** @import { Module } from '#src/types.d.ts' */
/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { LiveCall } from '../types.d.ts' */
/** @import { RequestOptions } from 'node:http' */
/** @import { TestContext } from 'node:test' */

/** @typedef {{ ws: WebSocket, frames: any[], closed: Promise<number> }} Tab */

/** What the fake console shows. */
let screen = 'first line';

/**
 * What the console's route last ran for.
 *
 * @type {LiveCall | undefined}
 */
let consoleCall;

/**
 * The console's route around a fake terminal: the stream itself is the real
 * one.
 *
 * @type {Module}
 */
const consoleModule = {
  name: 'console',
  async routes(app, ctx) {
    app.get(
      '/orchestrators/:id/pane/stream',
      { preHandler: requireAdmin() },
      (request, reply) => {
        consoleCall = liveCall.getStore();

        return streamPane(request, reply, /** @type {any} */ (ctx), {
          id: 'main',
          capture: async () => ({ text: screen, mode: 'tmux' }),
        });
      }
    );
  },
};

/** @type {TestDaemon} */
let d;

before(async () => {
  d = await startTestDaemon({ modules: [consoleModule] });

  for (const name of ['mine', 'other']) {
    await d.services.projects.create({
      name,
      sourceKind: 'path',
      source: `/srv/${name}`,
    });
  }
});

after(() => d.stop());

/**
 * A dashboard session of a new person, as the browser presents it.
 *
 * @param {string} name - The person's name
 * @param {{ base?: TestDaemon, person?: Record<string, unknown> }} [options]
 * - The daemon, and the person's roles and permissions
 * @returns {Promise<{ personId: string, sessionId: string, headers: { cookie: string, origin: string } }>}
 * The person, the raw session id and the headers
 */
const signIn = async (
  name,
  { base = d, person = { roles: ['owner'] } } = {}
) => {
  const { id } = await base.services.people.create({ name, ...person });
  const session = await startSession(base, id);

  return { personId: id, ...session };
};

/**
 * Ends a session, and with it its sockets at once: a test that mocks timers
 * must not leave one that a later test's mock would clear.
 *
 * @param {{ sessionId: string }} who - Whose
 * @returns {Promise<unknown>}
 */
const signOut = ({ sessionId }) => d.services.webSessions.revoke(sessionId);

/**
 * Asks for the socket.
 *
 * @param {Record<string, string>} headers - The upgrade's headers
 * @param {{ base?: TestDaemon, path?: string, autoPong?: boolean }} [options]
 * - Where, and whether it answers pings as a browser does
 * @returns {Promise<Tab | number>} The open socket, or the status it was
 * refused with
 */
const ask = (headers, { base = d, path = LIVE_PATH, autoPong = true } = {}) =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(`${base.url.replace('http', 'ws')}${path}`, {
      headers,
      autoPong,
    });
    /** @type {any[]} */
    const frames = [];
    /** @type {PromiseWithResolvers<number>} */
    const closed = Promise.withResolvers();
    /** @type {Map<number, string>} */
    const parts = new Map();
    ws.on('message', data => {
      const frame = JSON.parse(String(data));
      const text = `${parts.get(frame.id) ?? ''}${frame.part}`;

      if (frame.part === undefined) {
        frames.push(frame);
      } else if (frame.last) {
        parts.delete(frame.id);
        frames.push(JSON.parse(text));
      } else {
        parts.set(frame.id, text);
      }
    });
    ws.on('close', code => closed.resolve(code));
    ws.on('open', () => resolve({ ws, frames, closed: closed.promise }));
    ws.on('unexpected-response', (_request, response) => {
      resolve(response.statusCode ?? 0);
      response.resume();
      ws.terminate();
    });
    ws.on('error', reject);
  });

/**
 * Opens the socket of a tab.
 *
 * @param {Parameters<typeof ask>} args - As `ask` takes them
 * @returns {Promise<Tab>} The open socket
 */
const openTab = async (...args) => {
  const answer = await ask(...args);
  assert.ok(typeof answer === 'object', `refused with ${answer}`);

  return answer;
};

/**
 * Sends a frame.
 *
 * @param {Tab} tab - The tab
 * @param {unknown} frame - The frame
 * @returns {void}
 */
const send = (tab, frame) => tab.ws.send(JSON.stringify(frame));

/**
 * Waits for a frame a tab received.
 *
 * @param {Tab} tab - The tab
 * @param {(frame: any) => boolean} wanted - Which one
 * @param {string} what - What it is, for the error
 * @returns {Promise<any>} The frame
 */
const received = async (tab, wanted, what) => {
  await waitUntil(() => tab.frames.some(wanted), { what });

  return tab.frames.find(wanted);
};

/**
 * Opens a stream and waits for the first answer to it.
 *
 * @param {Tab} tab - The tab
 * @param {number} id - The stream's id
 * @param {string} get - The route
 * @param {string} [last] - The last event id seen
 * @returns {Promise<any>} The first frame about it
 */
const stream = (tab, id, get, last) => {
  send(tab, { id, get, last });

  return received(tab, frame => frame.id === id, `an answer to ${get}`);
};

/**
 * The names and texts of the events a stream carried.
 *
 * @param {Tab} tab - The tab
 * @param {number} id - The stream
 * @returns {any[]} Its events
 */
const eventsOf = (tab, id) =>
  tab.frames.filter(frame => frame.id === id && 'data' in frame);

/**
 * Appends an alert, which every owner may read.
 *
 * @param {string} text - Its text
 * @param {TestDaemon} [base] - The daemon
 * @returns {Promise<unknown>}
 */
const alert = (text, base = d) =>
  base.services.eventsLog.append('alert', {
    data: { level: 'info', kind: 'test', text },
  });

/**
 * Sends a request with an `Upgrade` header and reads the plain answer.
 *
 * @param {RequestOptions} options - Where
 * @returns {Promise<number>} The status
 */
const upgradeStatus = async options => {
  const asked = httpRequest({
    ...options,
    headers: {
      connection: 'Upgrade',
      upgrade: 'websocket',
      'sec-websocket-version': '13',
      'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
    },
  });
  const answer = once(asked, 'response');
  asked.end();
  const [response] = await answer;
  response.resume();

  return response.statusCode;
};

describe('opening the socket', () => {
  it('takes a signed-in dashboard page and no other caller', async () => {
    const { headers } = await signIn('Opener');
    const { origin, ...signed } = headers;
    const { cookie } = signed;
    const { token } = await d.services.tokens.create({
      label: 'script',
      role: 'admin',
    });
    const bearer = { authorization: `Bearer ${token}` };

    /** @type {[string, number, Record<string, string>, string?][]} */
    const callers = [
      ['nobody', 401, { origin }],
      [
        'an unknown session',
        401,
        { cookie: `${SESSION_COOKIE_INSECURE}=nope`, origin },
      ],
      ['a token', 403, { ...bearer, origin }],
      ['a token next to a session', 403, { ...headers, ...bearer }],
      [
        'a token in the URL',
        401,
        { origin },
        `${LIVE_PATH}?token=${token}&access_token=${token}`,
      ],
      ['no origin', 403, signed],
      ['a foreign origin', 403, { ...signed, origin: 'https://evil.example' }],
      [
        'another port of this host',
        403,
        { ...signed, origin: 'http://127.0.0.1:1' },
      ],
      ["a session's cookie without its page's key", 401, { cookie, origin }],
    ];

    for (const [who, status, sent, path] of callers) {
      const answer = await ask(sent, { path });
      assert.equal(answer, status, who);
    }

    const tab = await openTab(headers);
    tab.ws.close();
  });

  it('answers a plain request without opening anything', async () => {
    const { headers } = await signIn('Plain');
    const allowed = await d.httpFetch(LIVE_PATH, { headers });
    assert.equal(allowed.status, 204);
    const anonymous = await d.httpFetch(LIVE_PATH);
    assert.equal(anonymous.status, 401);
    await anonymous.body?.cancel();
  });

  it('is not on the unix socket, whose caller is no dashboard page', async t => {
    if (process.platform === 'win32') {
      t.skip('a named pipe');

      return;
    }

    const status = await upgradeStatus({
      socketPath: d.socket,
      path: LIVE_PATH,
    });
    assert.equal(status, 403);
  });

  it('drops a refused connection its client leaves open', async () => {
    const anonymous = await refusedUpgrade(d, LIVE_PATH);
    assert.equal(anonymous, 401);
    const unknown = await refusedUpgrade(d, '/nope');
    assert.equal(unknown, 404);
  });

  it('survives a connection that breaks while it is let in', async () => {
    const { server } = d.daemon.server.app;
    const broken = once(server, 'upgrade');
    const asked = ask({});
    const [, connection] = await broken;
    // Without a listener the error would end this process.
    connection.destroy(new Error('reset'));
    await assert.rejects(asked);
  });

  it('believes a trusted proxy about HTTPS, as every request does', async t => {
    const proxy = '192.0.2.1';
    await using proxied = await startTestDaemon({
      env: { VESPIARY_TRUST_PROXY: proxy },
    });
    const { app } = proxied.daemon.server;
    app.server.on('connection', connection =>
      Object.defineProperty(connection, 'remoteAddress', { value: proxy })
    );
    const inject = t.mock.method(app, 'inject');
    await proxied.services.settings.update('dashboard', {
      origins: ['https://hive.example'],
    });
    const { sessionId } = await signIn('Proxied', { base: proxied });
    const forwarded = {
      cookie: `${SESSION_COOKIE}=${sessionId}`,
      'x-vespiary-key': proxied.services.webSessions.browserKeys(sessionId).key,
      origin: 'https://hive.example',
      'x-forwarded-for': '203.0.113.9',
      'x-forwarded-proto': 'https',
    };
    const tab = await openTab(forwarded, { base: proxied });
    const opened = await stream(tab, 1, '/events');
    assert.deepEqual(opened, { id: 1, open: true });
    assert.deepEqual(
      inject.mock.calls.map(call => {
        const [request] = /** @type {any[]} */ (call.arguments);

        return request.headers['x-forwarded-for'];
      }),
      ['203.0.113.9', '203.0.113.9'],
      'the rate limit counts the page, not the proxy'
    );

    const elsewhere = await ask(
      { ...forwarded, origin: proxied.url },
      { base: proxied }
    );
    assert.equal(elsewhere, 403);
  });

  it(`takes ${LIVE_MAX_SOCKETS} sockets of one session`, async () => {
    const { headers } = await signIn('Tabs');
    const tabs = [];

    for (let n = 0; n < LIVE_MAX_SOCKETS; n++) {
      const tab = await openTab(headers);
      tabs.push(tab);
    }

    const extra = await ask(headers);
    assert.equal(extra, 429);

    const other = await signIn('Tabs of another');
    const elsewhere = await openTab(other.headers);
    elsewhere.ws.close();

    tabs[0]?.ws.close();
    await tabs[0]?.closed;
    const again = await openTab(headers);

    for (const tab of [...tabs, again]) {
      tab.ws.close();
    }
  });
});

describe('the streams on the socket', () => {
  it('carries the events, and replays from the last one seen', async () => {
    const { headers } = await signIn('Reader');
    const tab = await openTab(headers);
    const opened = await stream(tab, 1, '/events?types=alert');
    assert.deepEqual(opened, { id: 1, open: true });

    await alert('one');
    await alert('two');
    await received(tab, frame => frame.data?.data.text === 'two', 'two');
    const [one, two] = eventsOf(tab, 1);
    assert.equal(one.event, 'alert');
    assert.equal(one.eventId, String(one.data.id));
    assert.equal(two.data.data.text, 'two');

    send(tab, { id: 1, close: true });
    await stream(tab, 2, '/events?types=alert', one.eventId);
    await received(
      tab,
      frame => frame.id === 2 && frame.eventId === two.eventId,
      'the replay'
    );
    await alert('three');
    await received(tab, frame => frame.data?.data.text === 'three', 'three');
    assert.deepEqual(
      eventsOf(tab, 2).map(frame => frame.data.data.text),
      ['two', 'three']
    );
    assert.equal(eventsOf(tab, 1).length, 2, 'the closed one went on');
    tab.ws.close();
  });

  it('tells a page that saw no event yet where to go on', async () => {
    const { headers } = await signIn('Quiet');

    for (const stored of ['some', 'none']) {
      if (stored === 'none') {
        await d.services.eventsLog.prune(Number.MAX_SAFE_INTEGER);
      }

      const newest = await d.services.eventsLog.maxId();
      const tab = await openTab(headers);
      await stream(tab, 1, '/events');
      const start = await received(
        tab,
        frame => 'eventId' in frame,
        'where it starts'
      );
      assert.deepEqual(start, {
        id: 1,
        event: 'start',
        eventId: String(newest),
      });
      tab.ws.close();

      const job = await jobWithOutput(d, 'mine', '');
      const back = await openTab(headers);
      await stream(back, 1, '/events', start.eventId);
      await received(
        back,
        frame =>
          frame.event === 'job.queued' && frame.data.subject.id === job.id,
        'what happened meanwhile'
      );
      back.ws.close();
    }
  });

  it('does not tell someone limited to some projects of an event in another', async () => {
    const { headers } = await signIn('Curious', {
      person: {
        roles: ['member'],
        permissions: { actions: ['ask'], projects: ['mine'] },
      },
    });
    await jobWithOutput(d, 'other', '');
    const tab = await openTab(headers);
    await stream(tab, 1, '/events');
    const job = await jobWithOutput(d, 'mine', '');
    const first = await received(
      tab,
      frame => 'eventId' in frame,
      'its own event'
    );
    assert.equal(first.event, 'job.queued');
    assert.equal(first.data.subject.id, job.id);
    tab.ws.close();
  });

  it('carries a job log to its end', async () => {
    const { headers } = await signIn('Logs');
    const job = await jobWithOutput(d, 'mine', 'first\n');
    const tab = await openTab(headers);
    await stream(tab, 1, `/jobs/${job.id}/output?tail=5&follow=1&paged=1`);
    const first = await received(tab, frame => 'data' in frame, 'the tail');
    assert.deepEqual(first, {
      id: 1,
      event: 'chunk',
      data: { text: 'first\n', next: 0 },
    });

    await appendFile(job.file, 'second\n');
    await received(tab, frame => frame.data?.text === 'second\n', 'a line');
    await d.services.queue.cancel(job.id, { by: 'test' });
    await received(tab, frame => frame.end, 'the end');
    assert.deepEqual(tab.frames.slice(-2), [
      { id: 1, event: 'end', data: { state: 'cancelled' } },
      { id: 1, end: true, retry: true },
    ]);
    tab.ws.close();
  });

  it('carries the audit log and the console, next to each other', async () => {
    const { headers } = await signIn('Watcher');
    const tab = await openTab(headers);
    await stream(tab, 1, '/audit/stream?action=fixture.live');
    await stream(tab, 2, '/orchestrators/main/pane/stream');
    const shown = await received(
      tab,
      frame => frame.id === 2 && 'data' in frame,
      'the console'
    );
    assert.deepEqual(shown.data.lines, ['first line']);
    assert.ok(!('event' in shown));
    assert.ok(consoleCall);
    assert.equal(consoleCall.output, undefined, 'its timers may open more');

    const entry = await d.services.audit.record({
      actor: 'tester',
      action: 'fixture.live',
      target: 'x',
      via: 'socket',
    });
    const audited = await received(
      tab,
      frame => frame.id === 1 && 'data' in frame,
      'the audit entry'
    );
    assert.equal(audited.event, 'audit');
    assert.equal(audited.eventId, entry);

    screen = 'second line';
    await received(
      tab,
      frame => frame.id === 2 && frame.data?.lines[0] === 'second line',
      'the next screen'
    );
    tab.ws.close();
  });

  it('gives each stream the checks and the answer of its route', async () => {
    const member = await signIn('Limited', {
      person: {
        roles: ['member'],
        permissions: { actions: ['ask'], projects: ['mine'] },
      },
    });
    const own = await jobWithOutput(d, 'mine', 'own\n');
    const foreign = await jobWithOutput(d, 'other', 'foreign\n');
    const tab = await openTab(member.headers);
    const refused = [
      '/audit/stream',
      '/orchestrators/main/pane/stream',
      `/jobs/${foreign.id}/output?follow=1`,
      '/jobs/j_unknown/log?follow=1',
      `/jobs/${own.id}/log?follow=1&tail=nope`,
      '/events?since=nope',
    ];

    for (const [index, path] of refused.entries()) {
      const response = await d.httpFetch(`/api/v1${path}`, {
        headers: member.headers,
      });
      const { error } = await response.json();
      const frame = await stream(tab, index + 1, path);
      assert.ok(response.status >= 400, path);
      assert.deepEqual(frame, {
        id: index + 1,
        end: true,
        status: response.status,
        error,
      });
    }

    const allowed = await stream(tab, 50, `/jobs/${own.id}/output?follow=1`);
    assert.deepEqual(allowed, { id: 50, open: true });
    await stream(tab, 51, '/events?types=job.');
    await d.services.queue.cancel(foreign.id, { by: 'test' });
    await d.services.queue.cancel(own.id, { by: 'test' });
    await received(tab, frame => frame.event === 'job.cancelled', 'its event');
    assert.deepEqual(
      eventsOf(tab, 51).map(frame => frame.data.subject.id),
      [own.id]
    );
    tab.ws.close();
  });

  it('opens nothing but the stream routes', async t => {
    const { headers } = await signIn('Prober');
    const job = await jobWithOutput(d, 'mine', 'text\n');
    const tab = await openTab(headers);
    const inject = t.mock.method(d.daemon.server.app, 'inject');
    const paths = [
      '/backup',
      '/status',
      '/tokens',
      '/live',
      '/events/recent',
      '/events/../backup',
      '/events/%2e%2e/backup',
      '/jobs/../backup?follow=1',
      '/jobs/%2e%2e/log?follow=1',
      `/jobs/${job.id}/output`,
      `/jobs/${job.id}/output?follow=0`,
      `/jobs/${job.id}/output?follow=1?x`,
      // Where the router stops reading.
      `/jobs/${job.id}/output?x=#&follow=1`,
      `/jobs/${job.id}/output#?follow=1`,
      '/events#',
      `/jobs/${job.id}/result?follow=1`,
      '/orchestrators/main/pane',
      '//example.com/events',
      'https://example.com/api/v1/events',
      'events',
      '',
    ];

    for (const [index, path] of paths.entries()) {
      const frame = await stream(tab, index + 1, path);
      assert.equal(frame.end, true, path);
      assert.equal(frame.status, 404, path);
      assert.equal(frame.retry, undefined, path);
    }

    assert.equal(inject.mock.callCount(), 0, 'a route ran');
    tab.ws.close();
  });

  it('closes on a frame it does not know, a reused id and too many streams', async () => {
    const { headers } = await signIn('Breaker');
    /** @type {[string, (tab: Tab) => void, number][]} */
    const cases = [
      ['no JSON', tab => tab.ws.send('nope'), 4002],
      [
        'a binary frame',
        tab => tab.ws.send(Buffer.from('{"id":1,"close":true}')),
        4002,
      ],
      [
        'another key',
        tab => send(tab, { id: 1, get: '/events', method: 'POST' }),
        4002,
      ],
      ['no id', tab => send(tab, { get: '/events' }), 4002],
      [
        'a header in the last id',
        tab => send(tab, { id: 1, get: '/events', last: '1\r\ncookie: x' }),
        4002,
      ],
      [
        'a reused id',
        tab => {
          send(tab, { id: 2, get: '/events' });
          send(tab, { id: 2, close: true });
          send(tab, { id: 2, get: '/events' });
        },
        4002,
      ],
      [
        'too many streams',
        tab => {
          for (let id = 1; id <= LIVE_MAX_STREAMS + 1; id++) {
            send(tab, { id, get: '/events' });
          }
        },
        4002,
      ],
      [
        'a frame that is too large',
        tab =>
          send(tab, { id: 1, get: `/events?${'x'.repeat(LIVE_FRAME_MAX)}` }),
        1009,
      ],
    ];

    for (const [what, act, code] of cases) {
      const tab = await openTab(headers);
      act(tab);
      const closed = await tab.closed;
      assert.equal(closed, code, what);
    }

    await waitUntil(() => d.daemon.server.streams.size === 0, {
      what: 'every stream to end with its socket',
    });
  });

  it('reads what the page sent before it closes, else the code can get lost', async () => {
    const { headers } = await signIn('Talker');
    const upgraded = once(d.daemon.server.app.server, 'upgrade');
    const tab = await openTab(headers);
    const [, connection] = await upgraded;
    const ended = once(connection, 'close');
    const start = connection.bytesRead;
    tab.ws.send('nope');

    // More than Node reads at once.
    for (let n = 0; n < 10; n++) {
      tab.ws.send(' '.repeat(10_000));
    }

    const code = await tab.closed;
    assert.equal(code, 4002);
    await ended;
    const read = connection.bytesRead - start;
    assert.ok(read > 100_000, `it read ${read} bytes`);
  });
});

it('counts a stream the page closed for as long as its route runs', async t => {
  const { headers } = await signIn('Impatient');
  const job = await jobWithOutput(d, 'mine', 'text\n');
  const { jobs } = d.services;
  const { readFile } = jobs;
  const reading = Promise.withResolvers();
  const reads = t.mock.method(
    jobs,
    'readFile',
    /** @type {typeof readFile} */ (
      async (...args) => {
        await reading.promise;

        return readFile(...args);
      }
    )
  );
  const tab = await openTab(headers);

  for (let id = 1; id <= LIVE_MAX_STREAMS + 1; id++) {
    send(tab, { id, get: `/jobs/${job.id}/output?follow=1` });
    send(tab, { id, close: true });
  }

  const code = await tab.closed;
  assert.equal(code, 4002);
  reading.resolve(undefined);
  await waitUntil(() => reads.mock.callCount() === LIVE_MAX_STREAMS, {
    what: 'the reads that had begun',
  });
  await Promise.all(reads.mock.calls.map(call => call.result));
  await waitUntil(() => d.daemon.server.streams.size === 0, {
    what: 'the late streams to close',
  });
  assert.deepEqual(tab.frames, []);
});

describe('a socket whose session ended', () => {
  it('closes at once when the session, passkey or person goes', async () => {
    const { people, webSessions } = d.services;
    /** @type {[string, (who: Awaited<ReturnType<typeof signIn>>) => Promise<unknown>][]} */
    const ways = [
      ['Signs out', who => webSessions.revoke(who.sessionId)],
      [
        'Loses a passkey',
        who => webSessions.removeCredential(`cred-${who.personId}`),
      ],
      ['Is demoted', who => people.update(who.personId, { roles: ['member'] })],
      ['Is removed', who => people.remove(who.personId)],
      ['Is logged out', () => webSessions.revokeAll()],
    ];
    await signIn('Stays owner');

    for (const [name, revoke] of ways) {
      const who = await signIn(name);
      const tab = await openTab(who.headers);
      await stream(tab, 1, '/events?types=alert');
      await stream(tab, 2, '/audit/stream');
      await revoke(who);
      await alert(`after ${name}`);
      const code = await tab.closed;
      assert.equal(code, 4001, name);
      assert.deepEqual(eventsOf(tab, 1), [], name);
      assert.equal(d.daemon.server.streams.size, 0, name);
    }
  });

  it('closes with the next heartbeat when it ended elsewhere', async t => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const { headers } = await signIn('Elsewhere');
    const tab = await openTab(headers);
    t.mock.timers.tick(SSE_KEEPALIVE_MS);
    await received(
      tab,
      frame => Object.keys(frame).length === 0,
      'a heartbeat'
    );

    // Another member of the cluster revoked it: this daemon hears nothing.
    t.mock.method(d.daemon.ctx.events, 'revoke', () => {});
    await d.services.webSessions.revokeAll();
    t.mock.timers.tick(SSE_KEEPALIVE_MS);
    const code = await tab.closed;
    assert.equal(code, 4001);
  });

  it('closes when its session cannot be checked', async t => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const { headers } = await signIn('Unchecked');
    const tab = await openTab(headers);
    t.mock.method(d.services.webSessions, 'lookup', async () => {
      throw new Error('no store');
    });
    t.mock.timers.tick(SSE_KEEPALIVE_MS);
    const code = await tab.closed;
    assert.equal(code, 1011);
  });

  it('ends the streams of someone demoted elsewhere with their next check', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
    await signIn('Stays owner too');
    const who = await signIn('Demoted elsewhere');
    const tab = await openTab(who.headers);
    const paths = [
      '/events?types=alert',
      '/audit/stream',
      '/orchestrators/main/pane/stream',
    ];

    for (const [index, path] of paths.entries()) {
      const opened = await stream(tab, index + 1, path);
      assert.equal(opened.open, true, path);
    }

    // Another member of the cluster did it: this daemon hears nothing.
    const heard = t.mock.method(d.daemon.ctx.events, 'revoke', () => {});
    await d.services.people.update(who.personId, { roles: ['member'] });
    t.mock.timers.tick(EVENT_SCOPE_RECHECK_MS);

    for (const [index, path] of paths.entries()) {
      const ended = await received(
        tab,
        frame => frame.id === index + 1 && frame.end,
        `the end of ${path}`
      );
      assert.equal(ended.retry, true, path);
    }

    const again = await stream(tab, 9, '/orchestrators/main/pane/stream');
    assert.equal(again.status, 403);
    heard.mock.restore();
    await signOut(who);
  });
});

/**
 * Lets a heartbeat pass, until each tab has its ping or closed.
 *
 * @param {TestContext} t - The test, with `setInterval`
 * mocked
 * @param {Tab[]} tabs - The tabs
 * @returns {Promise<void>}
 */
const heartbeat = async (t, tabs) => {
  const heard = tabs.map(tab =>
    Promise.race([once(tab.ws, 'ping'), tab.closed])
  );
  t.mock.timers.tick(SSE_KEEPALIVE_MS);
  await Promise.all(heard);
};

it('drops a page that went away without a word', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const who = await signIn('Asleep');
  const awake = await openTab(who.headers);
  const asleep = await openTab(who.headers, { autoPong: false });

  for (let beat = 1; beat <= LIVE_MISSED_PONGS; beat++) {
    await heartbeat(t, [awake, asleep]);
    assert.equal(asleep.ws.readyState, WebSocket.OPEN, `beat ${beat}`);
    // Answered after the pong went out, so the daemon has that one.
    await stream(awake, beat, '/nope');
  }

  await heartbeat(t, [awake, asleep]);
  await asleep.closed;
  assert.equal(awake.ws.readyState, WebSocket.OPEN);
  await signOut(who);
});

it('keeps a page whose answers come late', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const who = await signIn('Far behind');
  const tab = await openTab(who.headers, { autoPong: false });
  const late = LIVE_MISSED_PONGS / 2;
  /** @type {Buffer[]} */
  const pings = [];
  tab.ws.on('ping', data => pings.push(data));

  for (let beat = 1; beat <= LIVE_MISSED_PONGS * 2; beat++) {
    await heartbeat(t, [tab]);
    assert.equal(tab.ws.readyState, WebSocket.OPEN, `beat ${beat}`);

    if (beat > late) {
      tab.ws.pong(pings[beat - late - 1]);
    }

    await stream(tab, beat, '/nope');
  }

  await signOut(who);
});

it('keeps a page that answers only the last of several pings', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const who = await signIn('Terse');
  const tab = await openTab(who.headers, { autoPong: false });
  /** @type {Buffer | undefined} */
  let last;
  tab.ws.on('ping', data => {
    last = data;
  });

  for (let beat = 1; beat <= LIVE_MISSED_PONGS * 2; beat++) {
    await heartbeat(t, [tab]);
    assert.equal(tab.ws.readyState, WebSocket.OPEN, `beat ${beat}`);

    if (beat % (LIVE_MISSED_PONGS - 1) === 0) {
      tab.ws.pong(last);
    }

    await stream(tab, beat, '/nope');
  }

  await signOut(who);
});

/**
 * Puts a line in front of the daemon that carries only so much. What it takes
 * ahead of that waits in the system's buffers, as before a real proxy.
 *
 * @param {TestContext} t - The test, which closes it
 * @param {number} rate - Its bytes a second towards the page
 * @returns {Promise<string>} Its address
 */
const slowLine = async (t, rate) => {
  const { hostname, port } = new URL(d.url);
  /** @type {Socket[]} */
  const ends = [];
  const server = createServer(page => {
    const daemon = connect(Number(port), hostname);
    ends.push(page, daemon);
    let since = performance.now();
    const pace = setInterval(() => {
      const size = Math.floor(((performance.now() - since) / 1000) * rate);
      const chunk = daemon.read(Math.min(size, daemon.readableLength));

      if (chunk || daemon.readableLength === 0) {
        since = performance.now();
        page.write(chunk ?? '');
      }
    }, 50);
    daemon.on('readable', () => {});
    page.pipe(daemon);
    page.on('error', () => daemon.destroy());
    page.on('close', () => daemon.destroy());
    daemon.on('error', () => page.destroy());
    daemon.on('close', () => {
      clearInterval(pace);
      page.destroy();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    ends.forEach(end => end.destroy());
    server.close();
  });
  const address = /** @type {AddressInfo} */ (server.address());

  return `http://127.0.0.1:${address.port}`;
};

describe('a slow reader', () => {
  it('hears of an event within seconds while the console and a log fill its line', async t => {
    const url = await slowLine(t, 24 * 1024);
    const { headers } = await signIn('Mobile');
    const log = `${JSON.stringify({ text: 'x'.repeat(1000) })}\n`;
    const job = await jobWithOutput(d, 'mine', log.repeat(500));
    const tab = await openTab(
      { ...headers, host: new URL(d.url).host },
      { base: /** @type {TestDaemon} */ ({ url }) }
    );
    const shown = screen;
    const busy = setInterval(() => {
      const line = `${performance.now()} ${'z'.repeat(80)}\n`;
      screen = line.repeat(1000);
    }, 400);
    t.after(() => {
      clearInterval(busy);
      screen = shown;
    });
    /** @type {Map<string, number>} */
    const seen = new Map();
    tab.ws.on('message', data => {
      const text = JSON.parse(String(data)).data?.data?.text;

      if (text) {
        seen.set(text, performance.now());
      }
    });
    await stream(tab, 1, '/events?types=alert');
    await stream(tab, 2, '/orchestrators/main/pane/stream');
    await stream(tab, 3, `/jobs/${job.id}/output?tail=500&follow=1`);

    for (let n = 1; n <= 4; n++) {
      await sleep(1000);
      const sent = performance.now();
      await alert(`slow ${n}`);
      await waitUntil(() => seen.has(`slow ${n}`), {
        what: `event ${n}`,
        timeoutMs: 15_000,
      });
      const took = Number(seen.get(`slow ${n}`)) - sent;
      assert.ok(took < 5000, `event ${n} took ${Math.round(took)} ms`);
    }

    tab.ws.close();
  });

  it('ends a replay whose page left in the middle of it', async t => {
    const { headers } = await signIn('Leaver');
    const newest = await d.services.eventsLog.maxId();

    for (let n = 0; n < 50; n++) {
      await alert('x'.repeat(1000));
    }

    const opened = t.mock.method(d.daemon.server.streams, 'add');
    const tab = await openTab(headers, { autoPong: false });
    await stream(tab, 1, '/events?types=alert', String(newest));
    const replay = opened.mock.calls[0]?.arguments[0];
    assert.ok(replay);
    const asked = t.mock.method(replay, 'ready');
    await waitUntil(() => asked.mock.callCount() > 2, {
      what: 'the replay to wait for the page',
    });
    tab.ws.terminate();
    await waitUntil(() => replay.closed(), { what: 'the stream to end' });
    const then = asked.mock.callCount();
    await sleep(10 * REPLAY_WAIT_MS);
    const since = asked.mock.callCount() - then;
    // One that still waits would keep this process from ending.
    asked.mock.mockImplementation(() => true);
    await sleep(2 * REPLAY_WAIT_MS);
    assert.ok(since <= 1, 'it still waits');
  });

  it('starts a log with less than over HTTP, and says where the rest is', async () => {
    const { headers } = await signIn('Long log');
    const line = `${'x'.repeat(1023)}\n`;
    const output = line.repeat(1.5 * 1024);
    const job = await jobWithOutput(d, 'mine', output);
    const tab = await openTab(headers);
    const path = `/jobs/${job.id}/output?tail=5000`;
    send(tab, { id: 1, get: `${path}&follow=1&paged=1` });
    const { data } = await received(tab, frame => 'data' in frame, 'the tail');
    assert.equal(data.text.length, LIVE_TAIL_BYTES);
    const response = await d.httpFetch(
      `/api/v1${path}&paged=1&before=${data.next}`,
      { headers }
    );
    const older = await response.json();
    assert.ok(older.text + data.text === output, 'a gap or an overlap');
    tab.ws.close();
  });

  it('starts a log of control characters, which take six bytes each', async () => {
    const { headers } = await signIn('Raw log');
    const output = '\0'.repeat(2 * LIVE_TAIL_BYTES);
    const job = await jobWithOutput(d, 'mine', output);
    const tab = await openTab(headers);
    send(tab, { id: 1, get: `/jobs/${job.id}/output?follow=1&paged=1` });
    const frame = await received(tab, ({ open }) => !open, 'the log');
    assert.equal(frame.data?.text.length, LIVE_TAIL_BYTES);
    tab.ws.close();
  });

  it('loses the large logs it does not read, never the event feed', async t => {
    const { headers } = await signIn('Slow');
    const job = await jobWithOutput(
      d,
      'mine',
      `${'"'.repeat(1023)}\n`.repeat(4 * 1024)
    );
    const tab = await openTab(headers);
    await stream(tab, 1, '/events?types=alert');
    tab.ws.pause();

    // Some 1 MiB each once escaped, 16 in all.
    const logs = Array.from({ length: 16 }, (_, index) => index + 2);
    const { streams } = d.daemon.server;
    const opened = t.mock.method(streams, 'add');

    for (const id of logs) {
      send(tab, {
        id,
        get: `/jobs/${job.id}/output?tail=5000&follow=1&paged=1`,
      });
    }

    await waitUntil(() => opened.mock.callCount() === logs.length, {
      what: 'every log to open',
    });
    // What nobody reads is not kept: the connection and the queue hold some.
    assert.ok(streams.size <= 1 + logs.length / 2, `${streams.size} go on`);
    await alert('while it slept');
    tab.ws.resume();
    await received(
      tab,
      frame => frame.data?.data?.text === 'while it slept',
      'the event'
    );
    // The ends of the logs may still be on their way behind the event.
    const ended = () => tab.frames.filter(frame => frame.end);
    await waitUntil(() => ended().length >= logs.length / 2, {
      what: 'the logs to end',
    });
    assert.ok(ended().every(frame => frame.id !== 1 && frame.retry === true));

    await alert('after');
    await received(
      tab,
      frame => frame.data?.data?.text === 'after',
      'the feed'
    );
    tab.ws.close();
  });
});

describe('the server around it', () => {
  it('works on a satellite, which answers every other upgrade as before', async () => {
    const { name, routes, rootRoutes } = createClusterModule();
    await using satellite = await startTestDaemon({
      env: {
        VESPIARY_CLUSTER_MODE: 'satellite',
        VESPIARY_PRIMARY_URL: 'http://127.0.0.1:9',
        VESPIARY_NODE_TOKEN: `vsp_n_0_${'a'.repeat(32)}`,
        VESPIARY_NODE_NAME: 'far',
      },
      modules: [{ name, routes, rootRoutes }],
    });
    const { headers } = await signIn('Far', { base: satellite });
    const tab = await openTab(headers, { base: satellite });
    await stream(tab, 1, '/events?types=alert');
    await alert('from the satellite', satellite);
    await received(tab, frame => 'data' in frame, 'its event');

    const { port } = new URL(satellite.url);
    const health = await upgradeStatus({ port, path: '/healthz' });
    assert.equal(health, 200);
    const tunnel = await upgradeStatus({
      port,
      path: '/api/v1/cluster/tunnel',
    });
    assert.equal(tunnel, 401);
  });

  it('stops promptly with sockets open', { timeout: 20_000 }, async t => {
    await using daemon = await startTestDaemon();
    const { headers } = await signIn('Late', { base: daemon });
    const tabs = [];

    for (let n = 0; n < 3; n++) {
      const tab = await openTab(headers, { base: daemon });
      await stream(tab, 1, '/events');
      tabs.push(tab);
    }

    tabs[2]?.ws.pause();
    // One more is still being let in.
    const { app } = daemon.daemon.server;
    const checking = Promise.withResolvers();
    const inject = t.mock.method(app, 'inject', () => checking.promise);
    const waiting = assert.rejects(ask(headers, { base: daemon }));
    await waitUntil(() => inject.mock.callCount() === 1, {
      what: 'the upgrade to wait',
    });
    const started = performance.now();
    await daemon.stop();
    const took = performance.now() - started;
    assert.ok(took < 5000, `took ${Math.round(took)} ms`);
    const codes = await Promise.all(tabs.slice(0, 2).map(tab => tab.closed));
    assert.deepEqual(codes, [1001, 1001]);
    tabs[2]?.ws.terminate();
    await waiting;
    checking.resolve({ statusCode: 401 });

    const late = new PassThrough();
    app.server.emit(
      'upgrade',
      { url: LIVE_PATH, headers, socket: { remoteAddress: '127.0.0.1' } },
      late,
      Buffer.alloc(0)
    );
    assert.ok(late.destroyed, 'one that came during the shutdown');
  });
});
