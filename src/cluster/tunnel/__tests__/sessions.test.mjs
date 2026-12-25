import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTunnelSessions } from '#services/tunnel-sessions.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { sessionReason } from '../tunnel-history.mjs';

it('categorizes closes without peer text', () => {
  for (const [cause, label] of Object.entries({
    shutdown: 'primary restarted',
    removed: 'drained and removed',
    revoked: 'token revoked',
    'missed-pong': 'heartbeat timeout',
    replaced: 'node restarted',
  })) {
    assert.equal(sessionReason(cause, 1006), label);
  }
  assert.equal(sessionReason('replaced', 4000, true), 'network lost');
  assert.equal(sessionReason(null, 1006), 'network lost');
  assert.equal(sessionReason(null, 1000), 'node restarted');
});

for (const driver of DRIVERS) {
  it(`retains ordered tunnel sessions and enrollment through restart and expiry (${driver})`, async t => {
    const fixture = await createTestServices({ driver });
    t.after(() => fixture.cleanup());
    const { services, clock, store } = fixture;
    await services.nodes.register({
      id: 'worker',
      name: 'Worker',
      role: 'satellite',
      version: '1',
    });
    const start = clock.now();
    const link = {
      id: 'a',
      nodeId: 'worker',
      since: start,
      remote: 'loopback',
      version: '1',
    };
    const first = await services.tunnelSessions.open(link);
    assert.equal(first, true);
    clock.advance(8000);
    const history = createTunnelSessions(fixture);
    await history.recover();
    const again = await history.open({ ...link, id: 'b', since: clock.now() });
    assert.equal(again, false);
    await history.close({
      id: 'b',
      at: clock.advance(4000),
      reason: 'node restarted',
      code: 1000,
      min: 2,
      max: 6,
    });
    await history.open({ ...link, id: 'c', since: clock.now(), version: '2' });
    const query = { hours: 1, limit: 3, offset: 0 };
    const page = await history.page(query);
    assert.deepEqual(
      page.sessions.map(row => [row.id, row.durationMs, row.reason]),
      [
        ['c', 0, null],
        ['b', 4000, 'update'],
        ['a', 8000, 'primary restarted'],
      ]
    );
    assert.equal(page.activity[0].reconnects, 2);
    assert.equal(page.sessions[0].nodeName, 'Worker');
    const filtered = await history.page({
      ...query,
      node: 'worker',
      limit: 1,
      offset: 1,
    });
    assert.equal(filtered.more, true);
    assert.equal(filtered.sessions[0].id, 'b');
    assert.equal(filtered.sessions[0].minMs, 2);
    assert.equal(filtered.sessions[0].maxMs, 6);
    const summary = await history.page({
      ...query,
      view: 'nodes',
      hours: 24,
      limit: 1,
    });
    assert.equal(summary.more, false);
    assert.equal(summary.sessions[0].id, 'c');
    assert.ok(
      Math.abs(summary.activity[0].uptime[11] - 12000 / 7200000) <
        Number.EPSILON
    );
    // The second range does not divide into twelve whole buckets.
    for (const ms of [0, 1]) {
      clock.advance(ms);
      const retained = await history.page({
        ...query,
        view: 'nodes',
        hours: 0,
      });
      assert.equal(retained.from, start);
      assert.deepEqual(retained.activity[0].uptime, Array(12).fill(1));
    }
    const oldest = await history.oldest();
    assert.equal(oldest, start);
    const deleted = await history.prune(clock.advance(1));
    assert.equal(deleted, 2);
    await store.run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<5001)
 INSERT INTO tunnel_sessions(id,node_id,hub_id,connected_at,disconnected_at,remote_kind,version,first_connection)
 SELECT CAST(i AS TEXT),'worker','hub',i,i+1,'loopback','1',0 FROM n`);
    const trimmed = await history.prune(0);
    assert.equal(trimmed, 2);
    await history.recover();
    await history.prune(clock.advance(1));
    const after = await history.open({ ...link, id: 'd', since: clock.now() });
    assert.equal(after, false);
  });
}
