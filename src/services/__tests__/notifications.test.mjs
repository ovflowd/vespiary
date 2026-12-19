import assert from 'node:assert/strict';
import { it } from 'node:test';

import { quiet } from '#messaging/notification-delivery.mjs';
import { createTestServices, createProject } from '#test/services.mjs';
import { syncBody } from '#updates/schemas.mjs';

import { notifications } from '../notifications.mjs';

const all = { projectIds: null, owner: 'alice', admin: true };
const page = { cursor: 0, limit: 100 };

it('scopes before counting, keeps decisions separate and drops resolved approvals', async () => {
  await using t = await createTestServices();
  const { services: s, clock } = t;
  const now = clock.now();
  const project = await createProject(s, 'hidden');
  const job = await s.queue.enqueue(
    { project: 'hidden', title: 'private', prompt: 'work' },
    { by: 'test' }
  );
  const approval = await s.approvals.create({
    kind: 'git.push',
    summary: 'push',
    jobId: job.id,
    requestedBy: 'test',
    timeoutSec: 60,
  });
  const keyPage = await notifications(s, all, now, page);
  assert.equal(keyPage.count, 1);
  const key = keyPage.items[0]?.key ?? '';
  const limited = {
    ...all,
    admin: false,
    projectIds: [],
    personId: 'somebody',
  };
  const hidden = await notifications(s, limited, now, page);
  assert.equal(hidden.count, 0);
  assert.deepEqual(hidden.items, []);
  await assert.rejects(
    notifications(s, limited, now, {
      ...page,
      change: { action: 'dismiss', key },
    }),
    { code: 'E_NOT_FOUND' }
  );
  const allowed = await notifications(
    s,
    { ...limited, projectIds: [project.id] },
    now,
    page
  );
  assert.equal(allowed.count, 1);
  const read = await notifications(s, all, now, {
    ...page,
    change: { action: 'readAll' },
  });
  assert.equal(read.items[0]?.read, true);
  assert.equal(read.count, 1);
  const muted = await notifications(s, all, now, {
    ...page,
    change: { action: '1h', key },
  });
  assert.equal(muted.count, 0);
  const other = await notifications(s, { ...all, owner: 'bob' }, now, page);
  assert.equal(other.items[0]?.read, false);
  await assert.rejects(
    s.approvals.decide(approval.ref, {
      approve: true,
      by: 'bob',
      via: 'web',
      roles: ['observer'],
    }),
    { code: 'E_FORBIDDEN' }
  );
  await s.approvals.decide(approval.ref, {
    approve: true,
    by: 'owner',
    via: 'web',
    roles: ['owner'],
  });
  const resolved = await notifications(s, { ...all, owner: 'bob' }, now, page);
  assert.equal(resolved.count, 0);
});

it('derives updates, packages, advisories, offline nodes, alerts and requests', async () => {
  await using t = await createTestServices();
  const { services: s, clock } = t;
  const now = clock.now();
  await s.nodes.register({
    id: 'n1',
    name: 'box',
    role: 'member',
    version: '1',
  });
  await s.kv.set('updates', 'report:n1', {
    checkedAt: now,
    items: [
      {
        id: 'agent:a',
        label: 'CLI',
        state: 'outdated',
        installed: '1',
        latest: '2',
        advisories: [{ id: 'CVE-123' }],
      },
    ],
    system: { packages: [{ name: 'git', installed: '1', candidate: '2' }] },
  });
  await s.eventsLog.append('alert', { data: { level: 'info', text: 'done' } });
  await s.requests.post({ source: 'web', text: 'help', fromLabel: 'bob' });
  const result = await notifications(s, all, now + 180000, page);
  assert.equal(result.count, 3);
  assert.equal(result.critical, 2);
  assert.deepEqual(result.items.map(r => r.kind).toSorted(), [
    'activity',
    'node',
    'request',
    'security',
    'update',
    'update',
  ]);
  await s.kv.set('updates', 'report:n1', { checkedAt: now, items: [] });
  const fixed = await notifications(s, all, now, { ...page, limit: 1 });
  assert.equal(fixed.count, 1);
  assert.equal(fixed.next, 1);
});

it('handles quiet hours across UTC midnight', () => {
  assert.ok(quiet(22, 6, 1));
  assert.ok(!quiet(22, 6, 6));
  assert.ok(!quiet(0, 0, 1));
});

it('resolves tunnel, account and usage conditions without exposing errors', async () => {
  await using t = await createTestServices();
  const { services: s, clock } = t;
  const now = clock.now();
  const account = await s.accounts.create({
    label: 'example',
    provider: 'codex',
    authKind: 'api_key',
    secret: 'mock',
  });
  await s.accounts.setError(account.id, 'sensitive reason');
  await s.usageWindows.record({
    provider: 'codex',
    accountId: account.id,
    windows: [
      {
        kind: 'weekly',
        usedPercent: 96,
        observedAt: now,
        resetsAt: now + 1000,
        windowMinutes: 10080,
      },
    ],
  });
  await s.nodes.register({
    id: 'remote',
    name: 'remote',
    role: 'satellite',
    version: '1',
  });
  const subject = { kind: 'node', id: 'remote' };
  await s.eventsLog.append('node.tunnel', { subject, data: { state: 'down' } });
  const data = await notifications(s, all, now, page);
  assert.deepEqual(data.items.map(r => r.kind).toSorted(), [
    'account',
    'activity',
    'node',
  ]);
  assert.doesNotMatch(JSON.stringify(data), /sensitive reason/);
  await s.accounts.setError(account.id, null);
  await s.eventsLog.append('node.tunnel', { subject, data: { state: 'up' } });
  const cleared = await notifications(s, all, now + 2000, page);
  assert.equal(cleared.count, 0);
});

it('resurfaces a snoozed job and replaces it with a finished notice', async () => {
  await using t = await createTestServices();
  const { services: s, clock } = t;
  const actor = { by: 'test' };
  await createProject(s, 'alpha');
  const job = await s.queue.enqueue(
    { project: 'alpha', title: 'work', prompt: 'work' },
    actor
  );
  await s.queue.park(job.id, actor);
  const pending = await notifications(s, all, clock.now(), page);
  assert.equal(pending.count, 0);
  assert.equal(pending.items.length, 1);
  const key = pending.items[0]?.key ?? '';
  const muted = await notifications(s, all, clock.now(), {
    ...page,
    change: { action: '1h', key },
  });
  assert.equal(muted.count, 0);
  assert.deepEqual(muted.items, []);
  clock.advance(3600000);
  const again = await notifications(s, all, clock.now(), page);
  assert.equal(again.items.length, 1);
  await s.queue.resume(job.id, actor);
  const lease = await s.queue.lease({ nodeId: 'n1' });
  assert.ok(lease);
  await s.queue.complete(job.id, lease.leaseToken, {});
  const done = await notifications(s, all, clock.now(), page);
  assert.equal(done.count, 0);
  assert.equal(done.items[0]?.detail, 'succeeded');
  assert.notEqual(done.items[0]?.key, key);
});

it('limits store and doctor warnings to administrators', async () => {
  await using t = await createTestServices();
  const { services: s, clock } = t;
  await s.settings.update('executor', {
    signing: { enabled: true, publicKey: 'ssh-ed25519 AAAA' },
  });
  const services = {
    ...s,
    backup: { ...s.backup, failedAt: clock.now() },
    health: {
      ...s.health,
      files: async () => ({ unlocked: [], deleted: ['db'] }),
    },
  };
  const owner = await notifications(services, all, clock.now(), page);
  assert.deepEqual(owner.items.map(row => row.kind).toSorted(), [
    'doctor',
    'store',
    'store',
  ]);
  const observer = await notifications(
    services,
    { ...all, admin: false },
    clock.now(),
    page
  );
  assert.equal(observer.count, 0);
});

it('scrubs every update confirmation field from stored reports', async () => {
  await using t = await createTestServices();
  const { services: s, clock } = t;
  const secret = 'token=samplevalue';
  await s.nodes.register({
    id: secret,
    name: secret,
    role: 'member',
    version: '1',
  });
  await s.kv.set('updates', `report:${secret}`, {
    checkedAt: clock.now(),
    items: [
      {
        id: secret,
        label: secret,
        installed: secret,
        latest: secret,
        state: 'outdated',
        applicable: true,
      },
    ],
  });
  const result = await notifications(s, all, clock.now(), page);
  assert.ok(result.items[0]?.update?.item.latest);
  assert.doesNotMatch(JSON.stringify(result), /samplevalue/);
});

it('accepts package manager versions and rejects unsafe satellite versions', () => {
  const item = {
    id: 'agent:a',
    kind: 'agent',
    label: 'CLI',
    installed: '1.2',
    latest: '2.0.0-rc.1+build',
    source: null,
    state: 'outdated',
    install: 'npm',
    path: null,
    applicable: true,
    command: null,
    note: null,
  };
  const last = {
    requestId: 'a',
    target: item.id,
    ok: true,
    from: item.installed,
    to: item.latest,
    at: 1,
  };
  const report = {
    nodeId: 'n',
    checkedAt: 1,
    latestCheckedAt: null,
    items: [item],
    last,
  };
  for (const installed of [
    '3.3a-3',
    '3.3a-3+deb12u1',
    '1:2.47.2-0.1',
    '2:1.0~rc1-0ubuntu1',
    '1.0~beta2-4.el9',
    '1.0^20260101gitabc-1.el9',
    '1.2.3-r0',
    '1.2.3_rc1-r2',
    '1:2.47.2-1',
    '2.47.2-1.2',
    '3.12.2_1',
    '10.0.22631.3155',
    '2.0.0-rc.1+build',
    '1',
    'a'.repeat(128),
  ]) {
    syncBody.parse({ report: { ...report, items: [{ ...item, installed }] } });
  }
  for (const installed of [
    '',
    'a'.repeat(129),
    '1 2',
    '1\n',
    '1\t',
    '1\0',
    'token=samplevalue',
  ]) {
    assert.equal(
      syncBody.safeParse({
        report: { ...report, items: [{ ...item, installed }] },
      }).success,
      false
    );
  }
  for (const field of ['installed', 'latest', 'from', 'to']) {
    const bad = { ...report, items: [{ ...item }], last: { ...last } };
    Object.assign(field in item ? bad.items[0] : bad.last, {
      [field]: '1.2.3+ghp_samplevalue',
    });
    assert.equal(syncBody.safeParse({ report: bad }).success, false, field);
  }
});

it('collapses repeated alerts before paging and applies personal changes to the whole row', async () => {
  await using t = await createTestServices();
  const { services: s, clock } = t;
  for (const text of ['same', 'different', 'same']) {
    await s.eventsLog.append('alert', {
      data: { kind: 'hooks', level: 'error', text },
    });
    clock.advance(1000);
  }
  const now = clock.now();
  const first = await notifications(s, all, now, { cursor: 0, limit: 1 });
  assert.equal(first.next, 1);
  assert.equal(first.items[0]?.occurrences, 2);
  assert.equal(first.count, 2);
  const key = first.items[0]?.key ?? '';
  const read = await notifications(s, all, now, {
    ...page,
    unread: '1',
    change: { action: 'read', key },
  });
  assert.equal(read.items.length, 1);
  const unread = await notifications(s, all, now, {
    ...page,
    query: 'same',
    change: { action: 'unread', key },
  });
  assert.equal(unread.unread, 2);
  const muted = await notifications(s, all, now, {
    ...page,
    change: { action: 'mute', kind: 'alert' },
  });
  assert.equal(muted.count, 0);
  const restored = await notifications(s, all, now, {
    ...page,
    change: { action: 'unmute', kind: 'alert' },
  });
  assert.equal(restored.items.length, 2);
});
