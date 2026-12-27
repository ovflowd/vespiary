import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { expectJson, startTestDaemon } from '#test/daemon.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

describe('Dismissing approvals over REST', () => {
  /** @type {TestDaemon} */
  let d;
  before(async () => {
    d = await startTestDaemon();
  });
  after(() => d.stop());

  /** @param {string} summary - What is asked
   * @returns {ReturnType<TestDaemon['services']['approvals']['create']>} The request */
  const request = summary =>
    d.services.approvals.create({
      kind: 'gate',
      summary,
      requestedBy: 'token:agent',
    });

  it('closes one request and records who did', async () => {
    const { ref } = await request('one');
    const response = await d.adminFetch(`/api/v1/approvals/${ref}/dismiss`, {
      method: 'POST',
    });
    const gone = await expectJson(response, 200);
    assert.equal(gone.state, 'cancelled');
    assert.equal(gone.dismissed, true);
    assert.ok(gone.decidedBy);
    const entries = await d.services.audit.list({
      action: 'approval.dismiss',
    });
    assert.deepEqual(
      entries.map(entry => entry.target),
      [ref]
    );
  });

  it('closes a selection and says which it left', async () => {
    const first = await request('two');
    const second = await request('three');
    const response = await d.adminFetch('/api/v1/approvals/bulk-decide', {
      method: 'POST',
      body: JSON.stringify({
        action: 'dismiss',
        ids: [first.id, second.id, 'missing'],
      }),
    });
    const result = await expectJson(response, 200);
    assert.deepEqual(result.decided, [first.ref, second.ref]);
    assert.equal(result.skipped.length, 1);
  });

  it('takes none from an agent token', async () => {
    const { ref } = await request('four');
    const { token } = await d.services.tokens.create({
      label: 'worker',
      role: 'agent',
    });
    const response = await fetch(`${d.url}/api/v1/approvals/${ref}/dismiss`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(response.status, 403);
    const kept = await d.services.approvals.get(ref);
    assert.equal(kept.state, 'pending');
  });
});
