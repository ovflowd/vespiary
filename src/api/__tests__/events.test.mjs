import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { startTestDaemon } from '#test/daemon.mjs';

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
 * @returns
 * {Promise<{ id: string | undefined, event: string | undefined, data: any }[]>}
 */
async function readEvents(response, count) {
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
    }
  }
  await reader.cancel();
  return events;
}

describe('SSE events', () => {
  it('replays from the events table after `since`, then streams live events', async () => {
    await d.services.eventsLog.append('alert', {
      data: { level: 'info', kind: 'test', text: 'one' },
    });
    await d.services.eventsLog.append('alert', {
      data: { level: 'info', kind: 'test', text: 'two' },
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
      data: { level: 'warn', kind: 'test', text: 'three' },
    });
    await d.services.eventsLog.append('alert', {
      data: { level: 'warn', kind: 'test', text: 'four' },
    });
    const events = await reading;
    assert.deepEqual(
      events.map(event => event.data.data.text),
      ['two', 'three', 'four']
    );
    assert.equal(events[0]?.event, 'alert');
    assert.equal(events[0]?.id, String(recent[0]?.id));
    assert.equal(events[0]?.data.type, 'alert');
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
