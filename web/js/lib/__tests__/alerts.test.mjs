import assert from 'node:assert/strict';
import { it } from 'node:test';

import { groupAlerts, needsAction, plain } from '../alerts.mjs';

/** @param {number} id - Sequence
 * @param {Record<string,unknown>} data - Alert fields
 * @returns {{ id: number; at: number; type: string; subject: { kind: string; id: string }; nodeId: string; data: Record<string, unknown> }} The id, 1000 and data.
 */
const event = (id, data) => ({
  id,
  at: id * 1000,
  type: 'alert',
  subject: { kind: 'job', id: 'work' },
  nodeId: 'local',
  data,
});

it('orders actions before notices, preserves the newest repeat and searches details', () => {
  const retry = {
    dedupeKey: 'retry',
    severity: 'warning',
    cta: 'Review',
    alertTitle: 'Review failed',
  };
  const events = [
    event(5, { severity: 'critical', alertTitle: 'Critical notice' }),
    event(4, retry),
    event(3, {
      severity: 'critical',
      cta: 'Decide',
      alertTitle: 'Review stuck',
      details: { message: 'No convergence' },
    }),
    event(2, {
      severity: 'warning',
      cta: 'Review',
      alertTitle: 'Another review',
    }),
    event(1, retry),
  ];
  const groups = groupAlerts(events, new Map());
  assert.deepEqual(
    groups.map(g => g.events.map(e => e.id)),
    [[3], [4, 1], [2], [5]]
  );
  assert.equal(
    groupAlerts(events, new Map(), 'CONVERGENCE')[0].action,
    'Decide'
  );
  assert.equal(
    groupAlerts(events, new Map([['work', 'Build guide']]), 'guide').length,
    4
  );
});

it('groups pending landings and keeps earlier landed work in history', () => {
  const data = {
    kind: 'review.autopilot',
    status: 'approved',
    cta: 'Land',
    alertTitle: 'Ready to land',
  };
  const groups = groupAlerts(
    [
      event(5, { ...data, cta: 'Review', verdict: 'CHANGES REQUESTED' }),
      event(4, { ...data, workId: 'another' }),
      event(3, { ...data, verdict: 'APPROVED' }),
      event(2, { resolves: data.kind, severity: 'success' }),
      event(1, { ...data, resolved: true }),
    ],
    new Map()
  );
  const ready = groups.filter(g => g.ready);
  assert.deepEqual(
    ready.map(g => g.events.map(e => e.id)),
    [[4, 3]]
  );
  assert.equal(groups.find(g => g.resolved)?.events[0].id, 1);
});

it('groups past repeats by how they ended', () => {
  const past = { dedupeKey: 'usage', severity: 'warning', resolved: true };
  const groups = groupAlerts(
    [
      event(3, { ...past, resolution: 'Dismissed' }),
      event(2, { ...past, resolution: 'Recovered' }),
      event(1, { ...past, resolution: 'Dismissed' }),
    ],
    new Map()
  );
  assert.deepEqual(
    groups.map(g => g.events.map(e => e.id)),
    [[3, 1], [2]]
  );
});

it('hides machine references from legacy messages', () => {
  assert.equal(
    plain(`j_01ma97d2qz6h56e1km64vt Review ${'a'.repeat(40)}`),
    'Review aaaaaaa'
  );
});

it('counts only fresh open problems someone here can solve', () => {
  const base = { severity: 'warning', cta: 'Open job' };
  const events = [
    event(9, { ...base, dedupeKey: 'fresh' }),
    event(8, { ...base, dedupeKey: 'fresh', stale: true }),
    event(7, { ...base, dedupeKey: 'old', severity: 'critical', stale: true }),
    event(6, { ...base, dedupeKey: 'over', resolved: true }),
    event(5, { ...base, dedupeKey: 'news', severity: 'info' }),
    event(4, { ...base, dedupeKey: 'limit', details: { resetsAt: null } }),
    event(3, { severity: 'info', cta: 'Land', dedupeKey: 'land' }),
    event(2, { ...base, dedupeKey: 'ask', cta: 'Decide' }),
    event(1, { ...base, dedupeKey: 'wake', cta: 'Wake' }),
  ];
  /**
   * @param {string[]} rights - What the viewer may do
   * @returns {number[][]} Permission combinations drawn from the supplied rights.
   */
  const waiting = rights =>
    groupAlerts(events, new Map(), '', right => rights.includes(right))
      .filter(needsAction)
      .map(g => g.events.map(e => e.id));
  assert.deepEqual(waiting(['operate', 'land', 'approve']), [
    [9, 8],
    [2],
    [1],
    [3],
  ]);
  assert.deepEqual(waiting(['approve']), [[9, 8], [2]]);
  assert.deepEqual(waiting([]), [[9, 8]]);
  const all = groupAlerts(events, new Map());
  assert.equal(all.at(-1)?.events[0].id, 7);
});

it('groups waiting landings, but not with those that went stale', () => {
  const data = {
    kind: 'review.autopilot',
    status: 'approved',
    severity: 'info',
    cta: 'Land',
  };
  const groups = groupAlerts(
    [3, 2, 1].map(id =>
      event(id, { ...data, workId: `work${id}`, stale: id === 1 })
    ),
    new Map()
  );
  assert.deepEqual(
    groups.map(g => [g.ready, g.stale, g.events.length]),
    [
      [true, false, 2],
      [true, true, 1],
    ]
  );
});

it('finds past alerts by why they ended', () => {
  const past = event(1, { resolved: true, resolution: 'Node recovered' });
  const found = groupAlerts([past], new Map(), 'recovered');
  assert.equal(found.length, 1);
  assert.equal(found[0].action, '');
});

it('keeps a short node reference in older recovery alerts', () => {
  assert.equal(
    plain(
      'Recovery requires the saved commit on node n_0123456789012345678901.'
    ),
    'Recovery requires the saved commit on node n_01234567.'
  );
});
