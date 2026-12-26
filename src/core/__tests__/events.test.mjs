import assert from 'node:assert/strict';
import { glob, readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

import { EVENT_TYPES } from '../constants.mjs';
import { createEventBus } from '../events.mjs';

/** @import { VespiaryEvent } from '../types.d.ts' */

/** Where the daemon appends an event with a literal type. */
const APPEND_CALL =
  /(?:eventsLog\.append|#append|tx\.append)\(\s*'([a-z_.]+)'/g;

/**
 * @param {string} type
 * @param {number} id
 * @returns {VespiaryEvent}
 */
const event = (type, id = 1) => ({
  id,
  at: 0,
  type,
  nodeId: 'n',
  subjectKind: null,
  subjectId: null,
  data: {},
});

describe('EventBus', () => {
  it('delivers to exact, prefix and wildcard listeners', () => {
    const bus = createEventBus();
    /** @type {string[]} */
    const seen = [];
    bus.on('job.queued', () => seen.push('exact'));
    bus.on('job.*', () => seen.push('prefix'));
    bus.on('*', () => seen.push('all'));
    bus.on('request.*', () => seen.push('other'));
    bus.emit('job.queued', event('job.queued'));
    assert.deepEqual(seen.toSorted(), ['all', 'exact', 'prefix']);
  });

  it('unsubscribes and isolates throwing listeners', () => {
    /** @type {unknown[]} */
    const errors = [];
    const bus = createEventBus({ onError: error => errors.push(error) });
    let calls = 0;
    const off = bus.on('alert', () => {
      calls += 1;
    });
    bus.on('alert', () => {
      throw new Error('boom');
    });
    bus.emit('alert', event('alert'));
    off();
    bus.emit('alert', event('alert'));
    assert.equal(calls, 1);
    assert.equal(errors.length, 2);
    assert.equal(bus.listenerCount('alert'), 1);
  });

  it('waitFor resolves with the matching event or null on timeout', async () => {
    const bus = createEventBus();
    const pending = bus.waitFor('approval.*', item => item.id === 2, 1000);
    bus.emit('approval.decided', event('approval.decided', 1));
    bus.emit('approval.decided', event('approval.decided', 2));
    const found = await pending;
    assert.equal(found?.id, 2);
    const none = await bus.waitFor('approval.*', () => true, 10);
    assert.equal(none, null);
    assert.equal(bus.listenerCount(), 0);
  });
});

describe('EVENT_TYPES', () => {
  it('lists every type the daemon appends, so live clients subscribe to it', async () => {
    const src = new URL('../../', import.meta.url);
    /** @type {Set<string>} */
    const appended = new Set();
    for await (const file of glob('**/*.mjs', {
      cwd: src,
      exclude: name => name === '__tests__',
    })) {
      const text = await readFile(new URL(file, src), 'utf8');
      for (const match of text.matchAll(APPEND_CALL)) {
        appended.add(String(match[1]));
      }
    }

    assert.ok(appended.has('orchestrator.state'), 'the scan finds appends');
    const missing = [...appended].filter(type => !EVENT_TYPES.includes(type));
    assert.deepEqual(missing, []);
  });
});
