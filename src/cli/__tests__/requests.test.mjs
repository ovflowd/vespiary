import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { json, ok } from './fixtures/command-daemon.mjs';

describe('queue, jobs, requests, approvals and board', () => {
  it('handles requests and replies', async () => {
    const request = await json([
      'requests',
      'add',
      'please look at the flaky test',
      '-t',
      'Flaky',
    ]);
    const open = await json(['requests', 'ls']);
    assert.ok(
      open.requests.some((/** @type {any} */ r) => r.id === request.id)
    );
    await ok(['requests', 'reply', request.id, 'on it', '--close']);
    const shown = await json(['requests', 'show', request.id]);
    assert.equal(shown.status, 'closed');
    const closed = await json(['requests', 'ls', '--status', 'closed']);
    assert.ok(
      closed.requests.some((/** @type {any} */ r) => r.id === request.id)
    );
  });
});
