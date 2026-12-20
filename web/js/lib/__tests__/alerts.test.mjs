import assert from 'node:assert/strict';
import { it } from 'node:test';

import { groupAlerts, plain } from '../alerts.mjs';

/** @param {number} id - Sequence
 * @param {Record<string,unknown>} data - Alert fields */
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
      event(4, { ...data, workId: 'another' }),
      event(3, data),
      event(2, { resolves: data.kind, severity: 'success' }),
      event(1, data),
    ],
    new Map()
  );
  assert.equal(groups[0].ready, true);
  assert.equal(groups[0].events.length, 2);
  assert.equal(groups.find(g => g.resolved)?.events[0].id, 1);
});

it('hides machine references from legacy messages', () => {
  assert.equal(
    plain(`j_01ma97d2qz6h56e1km64vt Review ${'a'.repeat(40)}`),
    'Review aaaaaaa'
  );
});

it('keeps superseded usage warnings resolved across pages', () => {
  const warning = {
    kind: 'usage.high',
    accountId: 'account',
    cta: 'Open usage',
  };
  const newest = event(101, { ...warning, resolved: true });
  const unrelated = Array.from({ length: 99 }, (_, i) =>
    event(100 - i, { kind: 'disk' })
  );
  const older = event(1, warning);
  const groups = groupAlerts([newest, ...unrelated, older], new Map());
  const usage = groups.filter(g => g.events[0].data.kind === 'usage.high');
  assert.deepEqual(
    usage.map(g => [g.resolved, g.events.map(e => e.id)]),
    [[true, [101, 1]]]
  );
});
