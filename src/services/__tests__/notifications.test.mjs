import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { it } from 'node:test';

import { quiet } from '#messaging/notification-delivery.mjs';
import {
  awaitRetry,
  finding,
  finish,
  head,
  report as reviewReport,
  setup,
} from '#test/review.mjs';
import { createTestServices, createProject } from '#test/services.mjs';
import { syncBody } from '#updates/schemas.mjs';
import { TERMS } from '#web/lib/terms.mjs';

import { feedOf } from '../notification-groups.mjs';
import {
  deliverySchema,
  inboxOf,
  notificationChange,
  notifications,
} from '../notifications.mjs';

/** @import { RunResult } from '#store/types.d.ts' */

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
  const requester = await s.people.create({ name: 'Sam' });
  const approval = await s.approvals.create({
    requesterId: requester.id,
    kind: 'git.push',
    summary: 'push',
    jobId: job.id,
    requestedBy: 'test',
    timeoutSec: 60,
  });
  const keyPage = await notifications(s, all, now, page);
  assert.equal(keyPage.count, 1);
  assert.equal(keyPage.items[0]?.requesterPersonId, requester.id);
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
  assert.equal(allowed.items[0]?.requesterPersonId, undefined);
  assert.equal(allowed.items[0]?.requestedBy, undefined);
  const read = await notifications(s, all, now, {
    ...page,
    change: { action: 'readAll' },
  });
  assert.equal(read.items[0]?.read, true);
  assert.equal(read.count, 0);
  const undone = await notifications(s, all, now, {
    ...page,
    change: { action: 'readSelected', keys: [key], read: false },
  });
  assert.equal(undone.items[0]?.read, false);
  await assert.rejects(
    notifications(s, limited, now, {
      ...page,
      change: { action: 'readSelected', keys: [key], read: true },
    }),
    { code: 'E_NOT_FOUND' }
  );
  const selected = await notifications(s, all, now, {
    ...page,
    change: { action: 'readSelected', keys: [key], read: true },
  });
  assert.equal(selected.items[0]?.read, true);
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
  await s.requests.post({
    source: 'web',
    text: 'Can I have the API key?',
    fromLabel: 'bob',
  });
  const result = await notifications(s, all, now + 180000, page);
  assert.equal(result.count, 3);
  assert.equal(result.critical, 2);
  assert.deepEqual(result.items.map(r => r.kind).toSorted(), [
    'activity',
    'node',
    'request',
    'security',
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
  await s.kv.set('integration.terms', `codex:${account.id}`, {
    version: TERMS.codex.version,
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
  const notice = data.items.find(row => row.kind === 'account');
  assert.equal(notice?.account?.lastErrorClass, 'other');
  assert.equal(notice?.account?.authKind, 'api_key');
  // Whoever operates is told of machines, not of accounts.
  const sre = await s.people.create({
    name: 'Sam',
    groups: [{ group: 'sre', projects: null }],
  });
  const operated = await inboxOf(s, sre, now);
  assert.deepEqual(
    operated.items.map(r => r.kind),
    ['node']
  );
  await s.accounts.setError(account.id, null);
  await s.eventsLog.append('node.tunnel', { subject, data: { state: 'up' } });
  const cleared = await notifications(s, all, now + 2000, page);
  assert.equal(cleared.count, 0);
});

it('resurfaces a snoozed job and replaces it with a finished notice', async () => {
  await using t = await createTestServices();
  const { services: s, clock } = t;
  const actor = { by: 'test' };
  const project = await createProject(s, 'alpha');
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
  assert.equal(done.items[0]?.projectId, project.id);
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
  assert.equal(result.items[0]?.path, '/updates');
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
    actions: '1',
    change: { action: 'read', key },
  });
  assert.equal(read.items.length, 1);
  assert.equal(read.count, 1);
  assert.equal(read.critical, 1);
  assert.notEqual(read.items[0]?.key, key);
  const event = await s.eventsLog.latest('notification.read');
  assert.ok(event);
  assert.ok(!JSON.stringify(event).includes(key));
  const unread = await notifications(s, all, now, {
    ...page,
    query: 'same',
    change: { action: 'unread', key },
  });
  assert.equal(unread.unread, 2);
  assert.equal(unread.count, 2);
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

it('rejects a stale delivery draft without changing the saved preferences', async () => {
  await using t = await createTestServices();
  const { services, clock } = t;
  const now = clock.now();
  const initial = await notifications(services, all, now, page);
  const change = notificationChange.parse({
    action: 'delivery',
    channels: ['web'],
    kinds: ['terms'],
    start: 9,
    end: 0,
    revision: initial.deliveryRevision,
  });
  assert.equal(change.action, 'delivery');
  const saved = await notifications(services, all, now, { ...page, change });
  assert.notEqual(saved.deliveryRevision, initial.deliveryRevision);
  await assert.rejects(
    notifications(services, all, now, {
      ...page,
      change: { ...change, start: 10 },
    }),
    { code: 'E_CONFLICT' }
  );
  const current = await notifications(services, all, now, page);
  assert.equal(current.delivery?.start, 9);
  assert.ok(deliverySchema.safeParse(current.delivery).success);
});

it('keeps each outstanding terms version actionable for all eligible owners until a shared receipt exists', async () => {
  await using t = await createTestServices();
  const { services: s, clock } = t;
  const now = clock.now();
  const account = await s.accounts.create({
    label: 'daily',
    provider: 'copilot',
    authKind: 'cli_login',
  });
  const other = await s.accounts.create({
    label: 'nightly',
    provider: 'copilot',
    authKind: 'cli_login',
  });
  const unused = await notifications(s, all, now, page);
  assert.deepEqual(unused.reviews, []);
  for (const login of [account, other, account]) {
    const ready = await s.accounts.ready(login.provider, login.id);
    assert.equal(ready, false);
  }
  const first = await notifications(s, all, now, page);
  assert.equal(first.count, 2);
  assert.equal(first.items[0].title, 'Review GitHub Copilot terms');
  assert.ok(first.items[0].detail.includes(TERMS.copilot.version));
  const keys = first.reviews.map(r => r.key);
  assert.equal(new Set(keys).size, 2);
  for (const scope of [
    { ...all, admin: false },
    { ...all, mayReview: false },
    { ...all, projectIds: [] },
  ]) {
    const hidden = await notifications(s, scope, now, page);
    assert.deepEqual(hidden.reviews, []);
    assert.equal(hidden.count, 0);
  }
  await s.kv.set('integration.terms', `copilot:${account.id}`, {
    version: 'old',
  });
  for (const change of /** @type {const} */ ([
    { action: 'readAll' },
    { action: 'dismiss', key: keys[0] },
  ])) {
    const repeated = await notifications(s, all, now + 1000, {
      ...page,
      change,
    });
    assert.deepEqual(
      repeated.items.map(row => row.key),
      keys
    );
    assert.ok(repeated.items.every(row => !row.read));
  }
  await s.kv.set('integration.terms', `copilot:${account.id}`, {
    person: 'Bob',
    version: TERMS.copilot.version,
  });
  const partial = await notifications(s, all, now, page);
  assert.deepEqual(
    partial.reviews.map(r => r.id),
    [`agent:${other.id}`]
  );
  await s.kv.set('integration.terms', `copilot:${other.id}`, {
    person: 'Alice',
    version: TERMS.copilot.version,
  });
  const cleared = await notifications(s, { ...all, owner: 'bob' }, now, page);
  assert.equal(cleared.count, 0);
});

it('lists a decision only for people who may choose an option, and what is for owners only for them', async () => {
  await using t = await createTestServices();
  const { services: s, clock } = t;
  const owner = await s.people.create({ name: 'Olga', roles: ['owner'] });
  const approver = await s.people.create({ name: 'Axel', roles: ['approver'] });
  const decision = await s.approvals.createDecision(
    {
      title: 'Ship it?',
      context: 'Needs an owner.',
      options: [
        { label: 'Ship', consequence: 'Go.' },
        { label: 'Hold', consequence: 'Wait.' },
      ],
    },
    { by: 'token:orchestrator' }
  );
  const command = await s.approvals.create({
    kind: 'command',
    summary: 'rm build',
    requestedBy: 'orchestrator',
    timeoutSec: 60,
  });
  const forOwners = [decision.ref];
  for (const kind of [
    'mcp-server',
    'gate.owner',
    'issue.write',
    'approval',
    'review-cap',
  ]) {
    const { ref } = await s.approvals.create(
      { kind, summary: 'Only an owner answers it', requestedBy: 'j_1' },
      { system: true }
    );
    forOwners.push(ref);
  }
  /**
   * @param {typeof owner} person - The reader
   * @returns {Promise<(string | undefined)[]>}
   */
  const refsFor = async person => {
    const inbox = await notifications(
      s,
      {
        person,
        recipientId: person.id,
        owner: `person:${person.id}`,
        projectIds: null,
        admin: false,
      },
      clock.now(),
      page
    );
    return inbox.items
      .map(row => row.ref)
      .filter(ref => ref === command.ref || forOwners.includes(String(ref)))
      .toSorted();
  };
  const ownerRefs = await refsFor(owner);
  assert.deepEqual(ownerRefs, [command.ref, ...forOwners].toSorted());
  const approverRefs = await refsFor(approver);
  assert.deepEqual(approverRefs, [command.ref]);
});

it('groups advisories by node before paging and reads only that group', async () => {
  await using t = await createTestServices();
  const { services: s, clock } = t;
  const now = clock.now();
  for (const id of ['one', 'two']) {
    await s.nodes.register({ id, name: id, role: 'member', version: '1' });
    await s.kv.set('updates', `report:${id}`, {
      checkedAt: now,
      items: [
        {
          id: 'agent:a',
          label: 'CLI',
          installed: '1',
          latest: '1',
          state: 'current',
          advisories: Array.from({ length: 32 }, (_, i) => ({
            id: `UBUNTU-CVE-2026-${i}`,
          })),
        },
      ],
    });
  }
  const first = await notifications(s, all, now, {
    ...page,
    limit: 1,
    kind: 'security',
  });
  assert.equal(first.next, 1);
  assert.equal(first.count, 2);
  const [group] = first.items;
  assert.equal(group.occurrences, 32);
  assert.equal(group.history?.length, 31);
  assert.match(group.summary ?? '', /^32 security alerts on (one|two)$/);
  const after = await notifications(s, all, now, {
    ...page,
    query: 'CVE-2026-31',
    change: { action: 'read', key: group.key },
  });
  assert.equal(after.count, 1);
  assert.equal(after.items.length, 2);
  for (const row of after.items) {
    assert.equal(row.read, row.key === group.key);
  }
});

it('shows the latest job failure reason and counts repeated terminal failures', async () => {
  await using t = await createTestServices();
  const { services: s, clock, store } = t;
  const now = clock.now();
  await createProject(s, 'build');
  const job = await s.queue.enqueue(
    { project: 'build', title: 'Build', prompt: 'work' },
    { by: 'test' }
  );
  await store.run("UPDATE jobs SET state = 'failed', error = ? WHERE id = ?", [
    'Required check timed out',
    job.id,
  ]);
  for (const at of [now - 1000, now]) {
    await store.run(
      "INSERT INTO events (at, type, node_id, subject_kind, subject_id) VALUES (?, 'job.failed', 'test', 'job', ?)",
      [at, job.id]
    );
  }
  const feed = await notifications(s, all, now, page);
  const failures = feed.items.filter(row => row.kind === 'job');
  assert.equal(failures.length, 1);
  assert.equal(failures[0]?.detail, 'Required check timed out');
  assert.equal(failures[0]?.occurrences, 2);
  await store.run('UPDATE jobs SET error = NULL WHERE id = ?', [job.id]);
  const legacy = await notifications(s, all, now, page);
  assert.equal(legacy.items.find(row => row.kind === 'job')?.detail, 'failed');
});

it('groups failed reruns by lineage and keeps unrelated work with the same title separate', async () => {
  await using t = await createTestServices();
  const { services: s, clock, store } = t;
  const input = { project: 'build', title: 'Build', prompt: 'work' };
  const actor = { by: 'test' };
  await createProject(s, input.project);
  const original = await s.queue.enqueue(input, actor);
  const unrelated = await s.queue.enqueue(input, actor);
  await store.run("UPDATE jobs SET state = 'failed' WHERE id IN (?, ?)", [
    original.id,
    unrelated.id,
  ]);
  const copy = await s.queue.rerun(original.id, actor);
  const now = clock.now();
  await store.run(
    "UPDATE jobs SET state = 'failed', error = ?, finished_at = ? WHERE id = ?",
    ['Runner exited', now + 1, copy.id]
  );
  const feed = await notifications(s, all, now + 1, page);
  const failures = feed.items.filter(row => row.kind === 'job');
  assert.equal(failures.length, 2);
  assert.equal(failures[0]?.path, `/jobs/${copy.id}`);
  assert.equal(failures[0]?.detail, 'Runner exited');
  assert.equal(failures[0]?.occurrences, 2);
  assert.equal(failures[0]?.history?.[0]?.path, `/jobs/${original.id}`);
  assert.equal(failures[1]?.path, `/jobs/${unrelated.id}`);
});

it('keeps an unread critical failure critical when a milder notice follows', () => {
  const failure = { series: 'job', count: 1 };
  const base = { kind: 'job', projectId: 'build', title: 'Build', failure };
  /** @type {any[]} */
  const rows = [
    { ...base, key: 'parked', severity: 'warning', at: 2 },
    { ...base, key: 'failed', severity: 'critical', at: 1 },
  ];
  /**
   * @param {[string,number][]} read - Read decisions
   * @returns {string[][]}
   */
  const severity = read =>
    feedOf(rows, { state: new Map(read), muted: new Set(), now: 3 }).map(
      row => [row.key, row.severity]
    );
  assert.deepEqual(severity([]), [['parked', 'critical']]);
  assert.deepEqual(severity([['failed', -1]]), [['parked', 'warning']]);
});

it('keeps failed sub-jobs of one parent apart, and groups only the reruns of each', async () => {
  await using t = await createTestServices();
  const { services: s, clock, store } = t;
  const input = { project: 'build', prompt: 'work' };
  const actor = { by: 'test' };
  await createProject(s, input.project);
  const parent = await s.queue.enqueue({ ...input, title: 'Release' }, actor);
  /** @type {string[]} */
  const ids = [];
  for (const title of ['Write notes', 'Update CI', 'Bump version']) {
    const job = await s.queue.enqueue(
      { ...input, title, parentId: parent.id },
      actor
    );
    ids.push(job.id);
    await store.run("UPDATE jobs SET state='failed', error=? WHERE id=?", [
      `${title} failed`,
      job.id,
    ]);
  }
  const [notes = '', ci = '', bump = ''] = ids;
  const copy = await s.queue.rerun(ci, actor);
  await store.run("UPDATE jobs SET state='failed' WHERE id=?", [copy.id]);
  const now = clock.now();
  const change = /** @type {const} */ ({ action: 'dismiss' });
  /**
   * @param {string} [key] - Row to dismiss first
   * @returns {Promise<Map<string, Awaited<ReturnType<typeof
   * notifications>>['items'][number]>>}
   */
  const failures = async key => {
    const feed = await notifications(s, all, now, {
      ...page,
      kind: 'job',
      ...(key && { change: { ...change, key } }),
    });
    assert.equal(feed.count, feed.items.length);
    return new Map(feed.items.map(row => [row.path, row]));
  };
  const rows = await failures();
  assert.deepEqual(
    [...rows].map(([path, row]) => [path, row.occurrences]).toSorted(),
    [
      [`/jobs/${notes}`, 1],
      [`/jobs/${bump}`, 1],
      [`/jobs/${copy.id}`, 2],
    ].toSorted()
  );
  assert.equal(
    rows.get(`/jobs/${notes}`)?.detail,
    'Write notes failed · Sub-job of Release'
  );
  assert.equal(
    rows.get(`/jobs/${copy.id}`)?.detail,
    'failed · Sub-job of Release'
  );
  const left = await failures(rows.get(`/jobs/${copy.id}`)?.key);
  assert.deepEqual(
    [...left.keys()].toSorted(),
    [`/jobs/${notes}`, `/jobs/${bump}`].toSorted()
  );
});

it('keeps a repeated failure dismissed after an update and once its events are pruned', async () => {
  await using t = await createTestServices();
  const { services: s, clock, store } = t;
  const now = clock.now();
  await createProject(s, 'build');
  const job = await s.queue.enqueue(
    { project: 'build', title: 'Build', prompt: 'work' },
    { by: 'test' }
  );
  await store.run(
    "UPDATE jobs SET state='failed', attempts=2, error='Timed out' WHERE id=?",
    [job.id]
  );
  for (let i = 0; i < 3; i += 1) {
    await s.eventsLog.append('job.failed', {
      subject: { kind: 'job', id: job.id },
      data: {},
    });
  }
  const feed = await notifications(s, all, now, page);
  const [row] = feed.items;
  assert.equal(row?.occurrences, 3);
  assert.equal(row?.state, 'failed');
  // The key earlier versions stored a dismissal under.
  const key = createHash('sha256')
    .update(`job:${job.id}failed2`)
    .digest('hex')
    .slice(0, 32);
  assert.equal(row?.key, key);
  await s.kv.set('notifications', all.owner, {
    [key]: Number.MAX_SAFE_INTEGER,
  });
  for (const limit of [0, 1, 3]) {
    await store.run(
      "DELETE FROM events WHERE id IN (SELECT id FROM events WHERE type='job.failed' ORDER BY id LIMIT ?)",
      [limit]
    );
    const after = await notifications(s, all, now, page);
    assert.deepEqual(after.items, []);
    assert.equal(after.count, 0);
  }
});

it('shows the next failure of a retried job after its last one was dismissed', async () => {
  await using t = await createTestServices();
  const { services: s, clock } = t;
  const now = clock.now();
  await createProject(s, 'build');
  const { id } = await s.queue.enqueue(
    {
      project: 'build',
      title: 'Build',
      prompt: 'work',
      maxAttempts: 1,
      metadata: { retries: 'three' },
    },
    { by: 'test' }
  );
  const seen = new Set();
  for (const again of [s.queue.resume, s.queue.retry, null]) {
    const job = await s.queue.lease({ nodeId: 'node' });
    assert.ok(job);
    await s.queue.fail(id, job.leaseToken, { error: 'Timed out' });
    const feed = await notifications(s, all, now, page);
    const [row] = feed.items;
    assert.equal(row?.detail, 'Timed out');
    seen.add(row.key);
    const after = await notifications(s, all, now, {
      ...page,
      change: { action: 'dismiss', key: row.key },
    });
    assert.deepEqual(after.items, []);
    await again?.(id, { by: 'test' });
  }
  assert.equal(seen.size, 3);
});

it('keeps a dismissed failure hidden while the review loop retries it', async () => {
  await using t = await createTestServices();
  const { services: s, clock } = t;
  await setup(t, { convergence: 'converge' });
  await s.reviews.tick();
  await finish(t, reviewReport(head, [finding()]));
  await s.reviews.tick();
  const failFix = async () => {
    const fix = await s.queue.lease({ nodeId: 'node' });
    assert.ok(fix);
    await s.queue.fail(fix.id, fix.leaseToken, {
      error: 'Timed out',
      retryable: false,
    });
    const feed = await notifications(s, all, clock.now(), page);
    return {
      id: fix.id,
      key: feed.items.find(row => row.detail?.startsWith('Timed out'))?.key,
    };
  };
  const { id, key } = await failFix();
  assert.ok(key);
  await notifications(s, all, clock.now(), {
    ...page,
    change: { action: 'dismiss', key },
  });
  for (const delay of [15000, 30000]) {
    await s.reviews.tick();
    await awaitRetry(t, delay);
    const again = await failFix();
    assert.deepEqual(again, { id, key: undefined });
  }
  await s.queue.retry(id, { by: 'test' });
  const retried = await failFix();
  assert.ok(retried.key);
});

it('shows a dismissed request once it is reopened or handed to a person', async () => {
  await using t = await createTestServices();
  const { services: s, clock } = t;
  const by = { by: 'test' };
  const now = clock.now();
  const { id } = await s.requests.post({
    text: 'Which limit?',
    source: 'mcp',
    fromLabel: 'someone',
  });
  /**
   * @param {'agent'|'human'} waitingOn - Who owes the reply
   * @param {number|null} staleAt - Since when it is late
   * @returns {Promise<RunResult>}
   */
  const wait = (waitingOn, staleAt) =>
    t.store.run('UPDATE requests SET waiting_on=?, stale_at=? WHERE id=?', [
      waitingOn,
      staleAt,
      id,
    ]);
  const dismiss = async () => {
    const feed = await notifications(s, all, now, page);
    const [row] = feed.items;
    assert.equal(row?.path, `/requests/${id}`);
    const after = await notifications(s, all, now, {
      ...page,
      change: { action: 'dismiss', key: row.key },
    });
    assert.deepEqual(after.items, []);
    return row.key;
  };

  await wait('agent', 1);
  const late = await dismiss();
  await s.requests.handOff(id, 'Needs a person', by);
  const asked = await dismiss();
  assert.notEqual(asked, late);
  // The key earlier versions stored a dismissal under.
  assert.equal(
    asked,
    createHash('sha256').update(`request:${id}`).digest('hex').slice(0, 32)
  );
  await s.requests.close(id, by);
  await s.requests.reopen(id, by);
  await wait('human', null);
  const reopened = await dismiss();
  assert.notEqual(reopened, asked);
});

it('links an alert to the page it names', async () => {
  await using t = await createTestServices();
  const { services: s, clock } = t;
  await s.eventsLog.append('alert', {
    subject: { kind: 'project', id: 'p1' },
    data: { level: 'warn', text: 'Answer me', page: '/projects?checks=p1' },
  });
  const { items } = await notifications(s, all, clock.now(), page);
  assert.deepEqual(
    items.map(item => item.path),
    ['/projects?checks=p1']
  );
});
