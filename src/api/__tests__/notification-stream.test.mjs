import assert from 'node:assert/strict';
import { it } from 'node:test';

import { startTestDaemon } from '#test/daemon.mjs';

import { testSession } from '../auth/__tests__/session-case.mjs';

/** @import { Response as InjectResponse } from 'light-my-request' */

/** @import {TestDaemon} from '#test/types.d.ts' */

/**
 * @param {TestDaemon} d - Daemon
 * @param {string} name - Signed-in person
 * @param {boolean} [restricted] - Whether the member has limited project access
 * @returns {Promise<{ cookie: string }>}
 */
const session = async (d, name, restricted = true) => {
  const { id } = await d.services.people.create({
    name,
    roles: ['member'],
    permissions: restricted ? { projects: [], actions: ['request'] } : null,
  });
  const { cookie } = await testSession(d.services, {
    credentialId: name,
    personId: id,
    userLabel: name,
  });
  return { cookie };
};

/**
 * @param {Response} response - Open stream
 * @returns {Promise<string>}
 * The first complete notification.read event, including its delimiter.
 */
const first = async response => {
  const reader = response.body?.getReader();
  assert.ok(reader);
  const decoder = new TextDecoder();
  let text = '';
  let event;
  while (!event) {
    const chunk = await reader.read();
    assert.ok(!chunk.done);
    text += decoder.decode(chunk.value, { stream: true });
    event = /event: notification\.read\ndata: [^\n]+\n\n/.exec(text)?.[0];
  }
  await reader.cancel();
  return event;
};

it('reads the whole event when data arrives in a later chunk', async () => {
  const encoder = new TextEncoder();
  const event =
    'event: notification.read\ndata: {"type":"notification.read"}\n\n';
  const response = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('event: notification.read\n'));
        controller.enqueue(
          encoder.encode('data: {"type":"notification.read"}\n')
        );
        controller.enqueue(encoder.encode('\n'));
        controller.close();
      },
    })
  );
  const received = await first(response);
  assert.equal(received, event);
});

it(
  'streams committed reads to both tabs, including replay, only for that person',
  { timeout: 15000 },
  async () => {
    const d = await startTestDaemon();
    try {
      const headers = await session(d, 'Avery');
      const other = await session(d, 'River', false);
      const since = await d.services.eventsLog.maxId();
      const path = '/api/v1/events?types=notification.read';
      const a = await d.httpFetch(path, { headers });
      const b = await d.httpFetch(path, { headers });
      const responses = Promise.all([first(a), first(b)]);
      /**
       * @param {object} body - Personal action
       * @returns {Promise<InjectResponse>}
       */
      const change = async body =>
        d.daemon.server.app.inject({
          method: 'POST',
          url: '/api/v1/notifications',
          headers: {
            ...headers,
            host: 'localhost',
            origin: 'http://localhost',
            'content-type': 'application/json',
          },
          payload: JSON.stringify(body),
        });
      const read = await change({ action: 'readAll' });
      assert.equal(read.statusCode, 200, read.body);
      const frames = await responses;
      for (const frame of frames) {
        assert.match(frame, /\ndata: \{.*"type":"notification\.read"/);
      }
      const replay = await d.httpFetch(`${path}&since=${since}`, { headers });
      const replayed = await first(replay);
      assert.equal(replayed, frames[0]);
      const recent = await d.httpFetch(
        '/api/v1/events/recent?types=notification.read',
        { headers: other }
      );
      const page = await recent.json();
      assert.deepEqual(page.events, []);
      const logs = await d.httpFetch(
        '/api/v1/logs?q=notification.read&limit=1',
        { headers: other }
      );
      assert.equal(logs.status, 200);
      const logPage = await logs.json();
      assert.deepEqual(logPage, { entries: [], next: null });
      const prefs = {
        action: 'delivery',
        kinds: ['usage'],
        channels: ['web'],
        start: 1,
        end: 3,
        startMinute: 45,
        onlyCritical: ['usage'],
        allowCritical: true,
      };
      const saved = await change(prefs);
      assert.equal(saved.statusCode, 200);
      assert.deepEqual(saved.json().delivery, prefs);
      const byChannel = {
        whatsapp: { kinds: ['usage'], intervalMinutes: 60 },
        slack: { kinds: [] },
      };
      const channels = ['web', 'slack', 'whatsapp'];
      const subscriptions = await change({
        action: 'delivery',
        channels,
        byChannel,
      });
      assert.deepEqual(subscriptions.json().delivery, {
        ...prefs,
        channels,
        byChannel,
      });
      const invalid = await change({ ...prefs, personId: 'another' });
      assert.equal(invalid.statusCode, 400);
      const refused = await change({ action: 'test', channel: 'telegram' });
      assert.equal(refused.statusCode, 403);
      const second = await d.httpFetch('/api/v1/notifications', {
        headers: other,
      });
      const own = await second.json();
      assert.equal(own.delivery, undefined);
    } finally {
      await d.stop();
    }
  }
);
