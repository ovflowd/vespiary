import assert from 'node:assert/strict';
import { it } from 'node:test';

import { optimisticFeed } from '../notification-feed.mjs';

const totals = { count: 5, critical: 2, unread: 20 };
const group = {
  key: 'alert',
  kind: 'alert',
  severity: 'critical',
  actionable: true,
  occurrences: 4,
  read: false,
  at: 0,
  title: 'Error',
  detail: 'Deploy',
  path: '/',
};
const info = {
  ...group,
  key: 'info',
  kind: 'activity',
  severity: 'info',
  actionable: false,
};
const mark = { action: 'read', key: group.key };

it('removes a group from actions and decrements global badge totals just once', () => {
  const view = optimisticFeed(totals, [group], [mark, mark], '&actions=1');
  assert.deepEqual(view.data, {
    count: 4,
    critical: 1,
    unread: 19,
    activityUnread: true,
  });
  assert.deepEqual(view.items, []);
  const all = optimisticFeed(totals, [group, info], [mark], '');
  assert.equal(all.items[0]?.read, true);
  assert.equal(group.read, false);
});

it('rolls back only the failed decision while other reads stay pending', () => {
  const pending = [mark, { action: 'read', key: info.key }];
  const loaded = [group, info];
  const view = optimisticFeed(totals, loaded, pending, '&unread=1');
  assert.deepEqual(view.items, []);
  const rollback = optimisticFeed(
    totals,
    loaded,
    pending.slice(1),
    '&unread=1'
  );
  assert.deepEqual(rollback.items, [group]);
  assert.deepEqual(rollback.data, {
    count: 5,
    critical: 2,
    unread: 19,
    activityUnread: true,
  });
  const all = optimisticFeed(
    totals,
    loaded,
    [{ action: 'readAll' }],
    '&actions=1'
  );
  assert.deepEqual(all.items, []);
  assert.deepEqual(all.data, {
    count: 0,
    critical: 0,
    unread: 0,
    activityUnread: false,
  });
});

it('hides dismissed cards across refreshes even in All and rolls back independently', () => {
  const read = { ...info, read: true };
  const pending = [group, read].map(({ key }) => ({ action: 'dismiss', key }));
  const rows = [{ ...group }, read];
  const view = optimisticFeed(totals, rows, pending, '');
  assert.deepEqual(view.items, []);
  assert.equal(view.data.critical, 1);
  assert.equal(view.data.unread, 19);
  const rollback = optimisticFeed(totals, rows, pending.slice(1), '');
  assert.deepEqual(rollback.items, [group]);
  assert.equal(rollback.data.count, totals.count);
});
