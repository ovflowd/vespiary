import assert from 'node:assert/strict';
import { once } from 'node:events';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { get } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { cli } from '#cli/__tests__/fixtures/cli.mjs';
import { createServices } from '#services/index.mjs';
import { openStore } from '#store/index.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { waitUntil } from '#test/wait.mjs';
import { transcriptRows } from '#web/lib/transcript.mjs';

import { testSession } from '../auth/__tests__/session-case.mjs';
import { EVENT_SCOPE_RECHECK_MS, FOLLOW_POLL_MS } from '../constants.mjs';

/** @import { VespiaryEvent } from '#core/types.d.ts' */

/** @import { TestContext } from 'node:test' */
/** @import { TestDaemon } from '#test/types.d.ts' */

/** @type {TestDaemon} */
let d;
before(async () => {
  d = await startTestDaemon();
});
after(() => d.stop());

/**
 * Reads SSE frames from a response until `count` events arrived.
 * @param {Response} response
 * @param {number} count
 * @param {(count:number)=>void} [received] - Observe poll boundaries
 * @returns
 * {Promise<{ id: string | undefined, event: string | undefined, data: any }[]>}
 */
async function readEvents(response, count, received) {
  const reader = /** @type {ReadableStream<Uint8Array>} */ (response.body)
    .pipeThrough(
      /** @type {TransformStream<Uint8Array, string>} */ (
        new TextDecoderStream()
      )
    )
    .getReader();
  /** @type {{ id: string | undefined, event: string | undefined, data: any }[]} */
  const events = [];
  let buffer = '';
  while (events.length < count) {
    const { value, done } = await reader.read();
    if (done) {
      break;
    }
    buffer += value;
    let boundary = buffer.indexOf('\n\n');
    while (boundary !== -1) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      boundary = buffer.indexOf('\n\n');
      const lines = frame.split('\n').filter(line => !line.startsWith(':'));
      if (lines.length === 0) {
        continue;
      }
      const field = (/** @type {string} */ name) =>
        lines
          .filter(line => line.startsWith(`${name}: `))
          .map(line => line.slice(name.length + 2));
      events.push({
        id: field('id')[0],
        event: field('event')[0],
        data: JSON.parse(field('data').join('\n')),
      });
      received?.(events.length);
    }
  }
  await reader.cancel();
  return events;
}

describe('SSE events', () => {
  it(
    'streams escalation and resolution in order without reply bodies',
    { timeout: 10000 },
    async () => {
      const marker = await d.services.eventsLog.maxId();
      const response = await d.adminFetch(
        `/api/v1/events?types=request.&since=${marker}`
      );
      const reading = readEvents(response, 4);
      const r = await d.services.requests.post({
        source: 'mcp',
        fromLabel: 'worker',
        text: 'Need guidance',
      });
      const approval = await d.services.requests.escalate(r.id, 'Publish?', {
        by: 'orchestrator',
      });
      await d.services.approvals.cancel(approval.id, { by: 'admin' });
      const events = await reading;
      assert.deepEqual(
        events.map(e => e.event),
        [
          'request.posted',
          'request.escalated',
          'request.replied',
          'request.closed',
        ]
      );
      assert.ok(events.every(e => e.data.subject.id === r.id));
      assert.doesNotMatch(JSON.stringify(events), /Publish\?/);
    }
  );
  it(
    'resumes filtered audit records after the last delivered ID',
    { timeout: 15000 },
    async () => {
      const { audit } = d.services;
      const entry = {
        actor: 'tester',
        action: 'fixture.live',
        target: 'matched_1',
        via: 'socket',
      };
      const initial = await audit.record(entry);
      const last = await audit.record(entry);
      const day = new Date().toISOString().slice(0, 10);
      const response = await d.adminFetch(
        `/api/v1/audit/stream?after=${initial}&action=fixture.live&actor=tester&search=MATCHED_1&since=${day}&until=${day}`,
        { headers: { 'last-event-id': last } }
      );
      assert.equal(response.status, 200);
      assert.equal(
        response.headers.get('cache-control'),
        'no-store, no-transform'
      );
      const frames = readEvents(response, 2);
      await audit.record({ ...entry, actor: 'other' });
      await audit.record({ ...entry, action: 'other' });
      await audit.record({ ...entry, target: 'matchedX1' });
      const first = await audit.record(entry);
      const second = await audit.record(entry);
      const received = await frames;
      assert.deepEqual(
        received.map(frame => [frame.event, frame.id, frame.data.id]),
        [
          ['audit', first, first],
          ['audit', second, second],
        ]
      );
    }
  );

  it(
    'delivers a smaller audit ID committed after a live match and replays it on reconnect',
    { timeout: 15000 },
    async () => {
      const { audit } = d.services;
      const { ctx } = d.daemon;
      const store = openStore({ driver: 'sqlite', url: ctx.config.store.url });
      await using resources = new AsyncDisposableStack();
      resources.defer(() => store.close());
      const release = Promise.withResolvers();
      const writer = createServices({
        ...ctx,
        store: {
          ...store,
          async run(sql, params) {
            await release.promise;
            return store.run(sql, params);
          },
        },
      });
      const entry = { actor: 'tester', action: 'fixture.late', via: 'socket' };
      const pending = writer.audit.record({ ...entry, target: 'A' });
      const url = '/api/v1/audit/stream?action=fixture.late';
      const response = await d.adminFetch(url);
      const delivered = Promise.withResolvers();
      const live = readEvents(response, 3, () => delivered.resolve(undefined));
      const printed = Promise.withResolvers();
      /** @type {string[]} */
      const output = [];
      const following = cli(
        [
          'audit',
          '--follow',
          '0',
          '--action',
          entry.action,
          '--limit',
          '2',
          '--json',
        ],
        {
          env: { VESPIARY_SOCKET: d.socket },
          onStdout: line => {
            output.push(JSON.parse(line).id);
            printed.resolve(undefined);
          },
        }
      );
      const b = await audit.record({ ...entry, target: 'B' });
      await Promise.all([delivered.promise, printed.promise]);
      release.resolve(undefined);
      const a = await pending;
      assert.ok(a < b);
      // --limit 2 must finish on the late publication alone, before C exists.
      const result = await following;
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(output, [b, a]);
      const c = await audit.record({ ...entry, target: 'C' });
      const reconnect = await d.adminFetch(url, {
        headers: { 'last-event-id': b },
      });
      const replay = readEvents(reconnect, 2);
      const [frames, resumed] = await Promise.all([live, replay]);
      assert.deepEqual(
        frames.map(frame => frame.id),
        [b, a, c]
      );
      assert.deepEqual(
        resumed.map(frame => frame.id),
        [a, c]
      );
      const page = await audit.page({ action: entry.action, limit: 3 });
      assert.deepEqual(
        page.entries.map(row => row.id),
        [c, a, b]
      );
      const older = await audit.page({ action: entry.action, before: a });
      assert.deepEqual(
        older.entries.map(row => row.id),
        [b]
      );
    }
  );

  it(
    'lists open and past alerts apart and closes dismissed ones for everyone',
    { timeout: 10_000 },
    async () => {
      const { eventsLog, audit } = d.services;
      const since = await eventsLog.maxId();
      /** @type {number[]} */
      const ids = [];
      for (const text of ['stuck', 'stuck', 'other']) {
        const event = await eventsLog.append('alert', {
          data: { level: 'warn', kind: 'general', text },
        });
        ids.push(event.id);
      }
      /**
       * @param {string} view - Alerts filter
       * @returns {Promise<VespiaryEvent[]>}
       */
      const list = async view => {
        const response = await d.adminFetch(
          `/api/v1/events/recent?alerts=${view}&limit=100`
        );
        assert.equal(response.status, 200);
        const { events } = /** @type {any} */ (await response.json());
        return events.filter((/** @type {any} */ e) => ids.includes(e.id));
      };
      const response = await d.adminFetch(
        `/api/v1/events?since=${since}&types=alert.changed`
      );
      const heard = readEvents(response, 1);
      const dismissed = await d.adminFetch('/api/v1/alerts/dismiss', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ids: [ids[1]] }),
      });
      const body = await dismissed.json();
      assert.deepEqual(body, { dismissed: 2 });
      const [open, past, [changed]] = await Promise.all([
        list('open'),
        list('history'),
        heard,
      ]);
      assert.deepEqual(
        open.map((/** @type {any} */ e) => [e.id, e.data.stale]),
        [[ids[2], false]]
      );
      assert.deepEqual(
        past.map((/** @type {any} */ e) => [e.id, e.data.resolution]),
        [
          [ids[1], 'Dismissed'],
          [ids[0], 'Dismissed'],
        ]
      );
      assert.deepEqual(changed.data.data, { count: 2 });
      const entries = await audit.page({ action: 'alert.dismiss', limit: 1 });
      assert.deepEqual(entries.entries[0]?.data, {
        ids: [ids[1]],
        dismissed: 2,
      });
      const invalid = await d.adminFetch(
        '/api/v1/events/recent?alerts=everything'
      );
      assert.equal(invalid.status, 400);
      await invalid.body?.cancel();
    }
  );

  it('reads the newest events of a type prefix, down to one', async () => {
    const appended = await d.services.eventsLog.append('job.progress', {
      data: { text: 'by prefix' },
    });
    await d.services.eventsLog.append('board.updated', {});
    const newest = await cli(
      ['events', '--recent', '--type', 'job.', '--limit', '1', '--json'],
      { env: { VESPIARY_SOCKET: d.socket } }
    );
    assert.equal(newest.code, 0, newest.stderr);
    assert.equal(newest.json().id, appended.id);
  });

  it('replays from the events table after `since`, then streams live events', async () => {
    await d.services.eventsLog.append('alert', {
      data: { level: 'info', kind: 'test', text: 'one' },
    });
    await d.services.eventsLog.append('alert', {
      data: {
        level: 'info',
        kind: 'test',
        text: 'two',
        error: 'Bearer hidden123',
      },
    });
    const recent = await d.services.eventsLog.recent({
      limit: 2,
      types: ['alert'],
    });
    const since = /** @type {number} */ (recent[1]?.id);
    const response = await d.adminFetch(
      `/api/v1/events?since=${since}&types=alert`
    );
    assert.equal(response.status, 200);
    assert.match(
      String(response.headers.get('content-type')),
      /^text\/event-stream/
    );
    const reading = readEvents(response, 3);
    await d.services.eventsLog.append('orchestrator.state', {
      data: { state: 'idle' },
    });
    await d.services.eventsLog.append('alert', {
      data: { level: 'warn', kind: 'test', text: 'three', token: 'hidden123' },
    });
    await d.services.eventsLog.append('alert', {
      data: { level: 'warn', kind: 'test', text: 'four' },
    });
    const events = await reading;
    assert.deepEqual(
      events.map(event => event.data.data.text),
      ['two', 'three', 'four']
    );
    assert.doesNotMatch(JSON.stringify(events), /hidden123/);
    assert.equal(events[0]?.event, 'alert');
    assert.equal(events[0]?.id, String(recent[0]?.id));
    assert.equal(events[0]?.data.type, 'alert');
  });

  it('replays more than a connection takes at once', async () => {
    const since = await d.services.eventsLog.maxId();
    const count = 400;

    for (let n = 1; n <= count; n++) {
      await d.services.eventsLog.append('alert', {
        data: { level: 'info', kind: 'test', text: `${n} ${'x'.repeat(500)}` },
      });
    }

    const response = await d.adminFetch(
      `/api/v1/events?since=${since}&types=alert`
    );
    const events = await readEvents(response, count);
    assert.deepEqual(
      events.map(event => Number.parseInt(event.data.data.text, 10)),
      Array.from({ length: count }, (_, index) => index + 1)
    );
  });

  it('replays more than the socket buffers hold', async () => {
    const since = await d.services.eventsLog.maxId();
    const text = 'x'.repeat(2000);
    for (let i = 0; i < 300; i++) {
      await d.services.eventsLog.append('alert', { data: { text } });
    }
    const response = await d.adminFetch(
      `/api/v1/events?types=alert&since=${since}`
    );
    const events = await readEvents(response, 300);
    assert.equal(events.length, 300);
  });

  it("reads the replays of a caller one at a time, beside other callers'", async t => {
    const since = await d.services.eventsLog.maxId();
    await d.services.eventsLog.append('alert', { data: { text: 'missed' } });
    const { signed } = await signIn('replayer', { roles: ['owner'] });
    const { eventsLog } = d.daemon.ctx.services;
    const { list } = eventsLog;
    const release = Promise.withResolvers();
    let reading = 0;
    t.mock.method(
      eventsLog,
      'list',
      async (/** @type {Parameters<typeof list>[0]} */ options) => {
        if (options?.after === since) {
          reading += 1;
          await release.promise;
        }
        return list(options);
      }
    );
    const url = `/api/v1/events?types=alert&since=${since}`;

    const responses = await Promise.all([
      d.adminFetch(url),
      d.adminFetch(url),
      d.httpFetch(url, { headers: signed }),
    ]);
    const replayed = Promise.all(
      responses.map(response => readEvents(response, 1))
    );
    await waitUntil(() => reading >= 2);
    await sleep(300);
    assert.equal(reading, 2);
    release.resolve(undefined);
    const events = await replayed;

    assert.deepEqual(
      events.map(([event]) => event?.data.data.text),
      ['missed', 'missed', 'missed']
    );
    assert.equal(reading, 3);
  });

  it('lets a caller replay beside its own stream that nobody reads', async () => {
    const since = await d.services.eventsLog.maxId();
    const text = 'x'.repeat(100_000);
    for (let i = 0; i < 100; i++) {
      await d.services.eventsLog.append('alert', { data: { text } });
    }
    const { signed } = await signIn('idler', { roles: ['owner'] });
    const url = `/api/v1/events?types=alert&since=${since}`;
    const unread = await d.httpFetch(url, { headers: signed });
    // Long enough to fill the socket, far short of the 30 s that end it.
    await sleep(1000);

    const other = await d.httpFetch(url, {
      headers: signed,
      signal: AbortSignal.timeout(25_000),
    });
    const events = await readEvents(other, 100);
    await unread.body?.cancel();

    assert.equal(events.length, 100);
  });

  it('accepts Last-Event-ID and type prefixes, and needs read access', async () => {
    await d.services.projects.create({
      name: 'sse',
      sourceKind: 'path',
      source: '/srv/sse',
    });
    const marker = await d.services.eventsLog.maxId();
    const response = await d.adminFetch('/api/v1/events?types=job.', {
      headers: { 'last-event-id': String(marker) },
    });
    const reading = readEvents(response, 2);
    const job = await d.services.queue.enqueue(
      { project: 'sse', title: 'x', prompt: 'y' },
      { by: 'test' }
    );
    await d.services.queue.cancel(job.id, { by: 'test' });
    const events = await reading;
    assert.deepEqual(
      events.map(event => event.event),
      ['job.queued', 'job.cancelled']
    );
    assert.deepEqual(events[0]?.data.subject, { kind: 'job', id: job.id });

    const anonymous = await d.httpFetch('/api/v1/events');
    assert.equal(anonymous.status, 401);
    await anonymous.body?.cancel();
  });

  it('streams live only when no position is given', async () => {
    await d.services.eventsLog.append('alert', { data: { text: 'old' } });
    const response = await d.adminFetch('/api/v1/events?types=alert');
    const reading = readEvents(response, 1);
    await d.services.eventsLog.append('alert', { data: { text: 'new' } });
    const events = await reading;
    assert.equal(events[0]?.data.data.text, 'new');
  });
});

/**
 * A dashboard session of a new person.
 *
 * @param {string} name - The person's name
 * @param {Record<string, unknown>} [person] - Their roles and permissions
 * @returns {Promise<{ personId: string, sessionId: string, signed: Record<string, string> }>}
 * The person, the raw session id and the headers of their browser
 */
const signIn = async (name, person = { roles: ['member'] }) => {
  const created = await d.services.people.create({ name, ...person });
  const { sessionId, headers: signed } = await testSession(d.services, {
    credentialId: `cred-${name}`,
    personId: created.id,
    userLabel: `${name}'s laptop`,
  });

  return {
    personId: created.id,
    sessionId,
    signed,
  };
};

/**
 * Opens the event stream, makes a change, lets the recheck come due and
 * sends an event, then reads the stream to its end. The test mocks
 * `Date`.
 *
 * @param {TestContext} t - The test
 * @param {RequestInit & { token?: string }} init - Who opens it
 * @param {() => Promise<unknown>} change - What changes meanwhile
 * @returns {Promise<string>} Everything the stream sent
 */
const streamAcross = async (t, init, change) => {
  const since = await d.services.eventsLog.maxId();
  const response = await d.httpFetch(`/api/v1/events?since=${since}`, init);
  assert.equal(response.status, 200);
  await change();
  t.mock.timers.tick(EVENT_SCOPE_RECHECK_MS + 1);
  await d.services.eventsLog.append('alert', {
    data: { level: 'info', kind: 'test', text: 'after the change' },
  });

  return response.text();
};

describe('change signals', () => {
  it('reach dashboard sessions, and no token or CLI', async () => {
    const env = { VESPIARY_SOCKET: d.socket };
    const { signed } = await signIn('Watcher');
    const limited = await signIn('Limited Watcher', {
      roles: ['member'],
      permissions: { actions: ['ask'], projects: [] },
    });
    const { token } = await d.services.tokens.create({
      label: 'signals',
      role: 'observer',
    });
    const account = await d.services.accounts.create({
      provider: 'claude',
      label: 'signals',
      authKind: 'api_key',
      secret: 'test',
    });
    const since = await d.services.eventsLog.maxId();
    // A session that resumes after an event, as a browser does.
    const session = await d.httpFetch('/api/v1/events', {
      headers: { ...signed, 'last-event-id': String(since) },
    });
    const limitedSession = await d.httpFetch('/api/v1/events', {
      headers: limited.signed,
    });
    const script = await d.httpFetch('/api/v1/events', { token });
    const bus = d.daemon.ctx.events;
    const listening = bus.listenerCount('*');
    const following = cli(['events', '--json', '--limit', '1'], { env });
    await waitUntil(() => bus.listenerCount('*') > listening);

    const disabled = await cli(['accounts', 'disable', account.id], { env });
    assert.equal(disabled.code, 0, disabled.stderr);
    const [signal] = await readEvents(session, 1);
    assert.equal(signal?.event, 'data.changed');
    assert.deepEqual(signal?.data.data, { area: 'account' });
    assert.equal(signal?.data.subject, null);
    // An id would make a reconnecting browser resume from it.
    assert.equal(signal?.id, undefined);
    assert.equal(signal?.data.id, undefined);
    const [toLimited] = await readEvents(limitedSession, 1);
    assert.deepEqual(toLimited, signal);

    await d.services.eventsLog.append('alert', {
      data: { level: 'info', kind: 'test', text: 'after the change' },
    });
    const [heard] = await readEvents(script, 1);
    assert.equal(heard?.event, 'alert');
    const printed = await following;
    assert.equal(printed.json().type, 'alert');
  });
});

describe('an open stream ends once its caller may no longer read it', () => {
  it('ends at sign-out, at logout-all, and once the person is removed', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const out = await signIn('Leaver');
    const signedOut = await streamAcross(t, { headers: out.signed }, () =>
      d.services.webSessions.revoke(out.sessionId)
    );
    assert.doesNotMatch(signedOut, /after the change/);

    const all = await signIn('Everyone');
    const loggedOut = await streamAcross(t, { headers: all.signed }, () =>
      d.services.webSessions.revokeAll()
    );
    assert.doesNotMatch(loggedOut, /after the change/);

    const gone = await signIn('Gone');
    const removed = await streamAcross(t, { headers: gone.signed }, () =>
      d.services.people.remove(gone.personId)
    );
    assert.doesNotMatch(removed, /after the change/);
  });

  it('ends once an owner is demoted or someone of every project is limited to some', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    await d.services.projects.create({
      name: 'only-this',
      sourceKind: 'path',
      source: '/srv/only-this',
    });
    const owner = await signIn('Demoted', { roles: ['owner'] });
    await signIn('Stays Owner', { roles: ['owner'] });
    const demoted = await streamAcross(t, { headers: owner.signed }, () =>
      d.services.people.update(owner.personId, { roles: ['member'] })
    );
    assert.doesNotMatch(demoted, /after the change/);

    const scripter = await signIn('Scripter', { roles: ['owner'] });
    const { token } = await d.services.tokens.create({
      label: 'script',
      role: 'observer',
      ownerId: scripter.personId,
    });
    const byToken = await streamAcross(t, { token }, () =>
      d.services.people.update(scripter.personId, { roles: ['member'] })
    );
    assert.doesNotMatch(byToken, /after the change/);

    const member = await signIn('Limited');
    const limited = await streamAcross(t, { headers: member.signed }, () =>
      d.services.people.update(member.personId, {
        permissions: { actions: ['ask'], projects: ['only-this'] },
      })
    );
    assert.doesNotMatch(limited, /after the change/);
  });

  it('ends once its token is revoked, and goes on while nothing changed', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const created = await d.services.tokens.create({
      label: 'watcher',
      role: 'observer',
    });
    const revoked = await streamAcross(t, { token: created.token }, () =>
      d.services.tokens.revoke(created.id)
    );
    assert.doesNotMatch(revoked, /after the change/);

    const kept = await signIn('Unchanged', { roles: ['owner'] });
    const response = await d.httpFetch('/api/v1/events?types=alert', {
      headers: kept.signed,
    });
    const reading = readEvents(response, 1);
    t.mock.timers.tick(EVENT_SCOPE_RECHECK_MS + 1);
    await d.services.eventsLog.append('alert', {
      data: { level: 'info', kind: 'test', text: 'still here' },
    });
    const [event] = await reading;
    assert.equal(event?.data.data.text, 'still here');
  });

  it('ends while no event arrives too', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
    const quiet = await signIn('Quiet');
    const response = await d.httpFetch('/api/v1/events', {
      headers: quiet.signed,
    });
    assert.equal(response.status, 200);
    const text = response.text();
    await d.services.webSessions.revoke(quiet.sessionId);
    t.mock.timers.tick(EVENT_SCOPE_RECHECK_MS + 1);
    const sent = await text;
    assert.match(sent, /^: connected/);
  });

  it("ends a followed job log once the caller's token is revoked", async t => {
    await d.services.projects.create({
      name: 'followed',
      sourceKind: 'path',
      source: '/srv/followed',
    });
    const job = await d.services.queue.enqueue(
      { project: 'followed', title: 'followed job', prompt: 'p' },
      { by: 'test' }
    );
    const created = await d.services.tokens.create({
      label: 'follower',
      role: 'observer',
    });
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const response = await d.httpFetch(`/api/v1/jobs/${job.id}/log?follow=1`, {
      token: created.token,
    });
    assert.equal(response.status, 200);
    await d.services.tokens.revoke(created.id);
    t.mock.timers.tick(EVENT_SCOPE_RECHECK_MS + 1);
    const sent = await response.text();
    assert.doesNotMatch(sent, /event: end/);
    await d.services.queue.cancel(job.id, { by: 'test' });
  });
});

it(
  'follows split UTF-8 JSONL and flushes EOF to both transcript clients',
  { timeout: 15000 },
  async () => {
    await d.services.projects.create({
      name: 'streamed',
      sourceKind: 'path',
      source: '/srv/streamed',
    });
    const job = await d.services.queue.enqueue(
      { project: 'streamed', provider: 'claude', title: 'stream', prompt: 'p' },
      { by: 'test' }
    );
    const files = d.services.jobs.files(job.id);
    await mkdir(files.dir, { recursive: true });
    const first = Buffer.from('{"type":"result","result":"café"}\n');
    const split = first.indexOf('é') + 1;
    await writeFile(files.output, first.subarray(0, split));
    const response = await d.adminFetch(
      `/api/v1/jobs/${job.id}/output?follow=1`
    );
    assert.equal(response.status, 200);
    const poll = Promise.withResolvers();
    const reading = readEvents(response, 4, count => {
      if (count === 2) {
        poll.resolve(undefined);
      }
    });
    const following = cli(['jobs', 'logs', job.id, '--pretty', '--follow'], {
      env: { VESPIARY_SOCKET: d.socket },
    });
    await appendFile(
      files.output,
      Buffer.concat([first.subarray(split), Buffer.from('{"type":"result",')])
    );
    await poll.promise;
    await appendFile(files.output, '"result":"last"}');
    await d.services.queue.cancel(job.id, { by: 'test' });
    const events = await reading;
    assert.equal(events.at(-1)?.event, 'end');
    const dashboard = transcriptRows('claude');
    for (const event of events) {
      if (event.event === 'chunk') {
        dashboard(event.data.text);
      }
    }
    const result = await following;
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, 'café\nlast\n');
    assert.deepEqual(
      dashboard('', true).map(row => row.text),
      ['café', 'last']
    );
  }
);

it('follows a job with large lines, also for a slow reader', async () => {
  await d.services.projects.create({
    name: 'large',
    sourceKind: 'path',
    source: '/srv/large',
  });
  const job = await d.services.queue.enqueue(
    { project: 'large', title: 'large lines', prompt: 'p' },
    { by: 'test' }
  );
  const files = d.services.jobs.files(job.id);
  await mkdir(files.dir, { recursive: true });
  await writeFile(files.output, `${'"'.repeat(10_000)}\n`.repeat(400));
  await d.services.queue.cancel(job.id, { by: 'test' });

  // A Unix socket holds far less than the first frame, so it stays unsent
  // until the client reads.
  const request = get({
    socketPath: d.socket,
    path: `/api/v1/jobs/${job.id}/output?follow=1&tail=500`,
  });
  const [response] = await once(request, 'response');
  await appendFile(files.output, 'last\n');
  await sleep(1.5 * FOLLOW_POLL_MS);

  let sent = '';
  for await (const part of response.setEncoding('utf8')) {
    sent += part;
  }
  const chunks = sent
    .split('\n')
    .filter(line => line.startsWith('data: {"text"'))
    .map(line => JSON.parse(line.slice('data: '.length)).text);
  assert.equal(chunks[0].length, 400 * 10_001);
  assert.equal(chunks[1], 'last\n');
  assert.match(sent, /event: end/);
});
