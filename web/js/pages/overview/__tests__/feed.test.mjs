import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { STATUS_EVENTS } from '../../../lib/constants.mjs';
import { matches } from '../../../lib/live.mjs';
import {
  ACTIVITY_LIMIT,
  ACTIVITY_TYPES,
  describeEvent,
  mergeActivity,
} from '../feed.mjs';

/** @import { LiveEvent } from '../../../types.d.ts' */

/**
 * An event of the stream.
 *
 * @param {number} id - Its id
 * @param {string} type - Its type
 * @param {Record<string, any>} [data] - Its data
 * @returns {LiveEvent} The event
 */
const event = (id, type, data = {}) => ({
  id,
  at: id * 1000,
  type,
  nodeId: 'n1',
  subject: null,
  data,
});

describe('activity feed', () => {
  it('leaves orchestrator state changes out, so they cannot push job events away', () => {
    assert.ok(!ACTIVITY_TYPES.includes('orchestrator.state'));
    const jobs = [1, 2, 3].map(id =>
      event(id, 'job.started', { title: `Job ${id}` })
    );
    const flips = Array.from({ length: 30 }, (_, index) =>
      event(10 + index, 'orchestrator.state', {
        state: index % 2 ? 'idle' : 'working',
      })
    );
    const merged = mergeActivity(jobs, flips);
    assert.deepEqual(
      merged.map(item => describeEvent(item)),
      ['Job started: Job 3', 'Job started: Job 2', 'Job started: Job 1']
    );
  });

  it('the orchestrator card still refreshes on state changes', () => {
    assert.ok(
      STATUS_EVENTS.some(pattern => matches('orchestrator.state', pattern))
    );
  });

  it('keeps the newest events, each once', () => {
    const recent = Array.from({ length: ACTIVITY_LIMIT }, (_, index) =>
      event(index + 1, 'job.queued', { title: `Job ${index + 1}` })
    );
    const live = [
      event(ACTIVITY_LIMIT, 'job.queued'),
      event(99, 'alert', { text: 'Disk low' }),
    ];
    const merged = mergeActivity(recent, live);
    assert.equal(merged.length, ACTIVITY_LIMIT);
    assert.equal(describeEvent(merged[0] ?? event(0, 'x')), 'Disk low');
    assert.equal(new Set(merged.map(item => item.id)).size, ACTIVITY_LIMIT);
  });

  it('says how an approval ended and who decided it, on one plain line', () => {
    assert.equal(
      describeEvent(
        event(1, 'approval.requested', {
          ref: 'P4MX',
          summary: 'Write back to `web-prod:site`\n2 to add or change',
        })
      ),
      'Approval P4MX requested: Write back to web-prod:site'
    );
    assert.equal(
      describeEvent(
        event(2, 'approval.decided', {
          ref: 'K7QF',
          state: 'approved',
          by: 'passkey:Demo laptop',
        })
      ),
      'Approval K7QF approved by Demo laptop'
    );
    assert.equal(
      describeEvent(
        event(3, 'approval.decided', {
          ref: 'K7QF',
          state: 'cancelled',
          by: 'cli',
        })
      ),
      'Approval K7QF withdrawn by the CLI'
    );
    assert.equal(
      describeEvent(event(4, 'approval.expired', { ref: 'B9KE' })),
      'Approval B9KE expired'
    );
  });
});
