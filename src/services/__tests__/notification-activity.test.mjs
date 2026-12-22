import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { it } from 'node:test';

import { formatMessage } from '#messaging/format.mjs';
import { createTestServices, createProject } from '#test/services.mjs';

import { classify } from '../notification-posts.mjs';
import { notifications } from '../notifications.mjs';

const all = { projectIds: null, owner: 'alice', admin: true };
const page = { cursor: 0, limit: 100 };
const day = 86400000;

it('separates status posts from decisions and failures even with a warning level', () => {
  for (const kind of [
    'job.done',
    'queue.progress',
    'orchestrator.recovered',
    'orchestrator.usage_limited',
    'usage',
    'progress',
  ]) {
    assert.equal(classify(kind, 'status', 'warn'), 'activity');
  }
  assert.equal(classify('job', 'Base Required CI failed: lint', 'warn'), 'ci');
  assert.equal(classify('orchestrator.prompt', 'Choose one', 'warn'), 'alert');
  assert.equal(classify('job', 'PR merged', 'info'), 'activity');
});

it('counts only human actions across filters, including after mark all read', async () => {
  await using t = await createTestServices();
  const { services: s, clock } = t;
  for (const kind of [
    'terms.review',
    'security',
    'ci.red',
    'hooks',
    'queue.progress',
    'usage',
  ]) {
    await s.eventsLog.append('alert', {
      data: { kind, level: kind === 'hooks' ? 'error' : 'warn', text: kind },
    });
  }
  const now = clock.now();
  const info = await notifications(s, all, now, {
    ...page,
    kind: 'activity',
    severity: 'info',
  });
  assert.equal(info.count, 4);
  assert.equal(info.critical, 3);
  assert.equal(info.items.length, 2);
  assert.ok(info.items.every(row => !row.actionable));
  const actions = await notifications(s, all, now, {
    ...page,
    actions: '1',
    change: { action: 'readAll' },
  });
  assert.equal(actions.unread, 0);
  assert.equal(actions.count, 0);
  assert.equal(actions.critical, 0);
  assert.deepEqual(actions.items, []);
});

it('clears only recovered orchestrators and leaves a new stale episode visible', async () => {
  await using t = await createTestServices();
  const { services: s, clock } = t;
  for (const orchestratorId of ['main', 'second']) {
    await s.eventsLog.append('alert', {
      data: {
        kind: 'orchestrator.stale',
        orchestratorId,
        level: 'warn',
        text: orchestratorId,
      },
    });
  }
  const first = await notifications(s, all, clock.now(), page);
  assert.equal(first.count, 2);
  assert.equal(first.items[0].occurrences, 1);
  await s.eventsLog.append('orchestrator.state', {
    data: { state: 'working', orchestratorId: 'main' },
  });
  const resumed = await notifications(s, all, clock.now(), page);
  assert.equal(resumed.items[0].detail, 'second');
  assert.equal(resumed.items[0].occurrences, 1);
  await s.eventsLog.append('alert', {
    data: { kind: 'orchestrator.recovered', orchestratorId: 'second' },
  });
  const restored = await notifications(s, all, clock.now(), page);
  assert.equal(restored.items[0].title, 'orchestrator recovered');
  assert.equal(restored.items[0].occurrences, 1);
  await s.eventsLog.append('alert', {
    data: { kind: 'orchestrator.stale', text: 'again' },
  });
  const next = await notifications(s, all, clock.now(), page);
  assert.equal(next.items[0].detail, 'again');
  assert.equal(next.items[0].occurrences, 1);
});

it('groups finished jobs before paging and searches earlier titles', async () => {
  await using t = await createTestServices();
  const { services: s, clock } = t;
  await createProject(s, 'alpha');
  for (const title of ['first', 'second']) {
    const job = await s.queue.enqueue(
      { project: 'alpha', title, prompt: 'work' },
      { by: 'test' }
    );
    const lease = await s.queue.lease({ nodeId: 'n1' });
    assert.ok(lease);
    await s.queue.complete(job.id, lease.leaseToken, {});
    clock.advance(1000);
  }
  const result = await notifications(s, all, clock.now(), {
    ...page,
    query: 'first',
    limit: 1,
  });
  assert.equal(result.next, null);
  const [group] = result.items;
  assert.equal(group.summary, '2 jobs finished in the last hour');
  assert.equal(group.title, 'second');
  assert.equal(group.history?.[0].title, 'first');
  assert.equal(group.kind, 'activity');
  assert.equal(group.severity, 'info');
  const dismissed = await notifications(s, all, clock.now(), {
    ...page,
    change: { action: 'dismiss', key: group.key },
  });
  assert.deepEqual(dismissed.items, []);
});

it('retains 50 visible posts, strips transport times, and ages reads and archives', async () => {
  await using t = await createTestServices();
  const { services: s, clock } = t;
  const { id } = await s.people.create({ name: 'Owner', roles: ['owner'] });
  const scope = { ...all, recipientId: id, owner: `person:${id}` };
  for (let i = 0; i < 55; i++) {
    const text = formatMessage('web', {
      kind: 'progress',
      text: `Done \`job_${i}\``,
      at: clock.now(),
    });
    await s.webChat.append({
      personId: id,
      kind: 'progress',
      direction: 'out',
      text,
      ownerOnly: true,
    });
    clock.advance(1);
  }
  const now = clock.now() - 1;
  const result = await notifications(s, scope, now, page);
  assert.equal(result.count, 0);
  assert.equal(result.unread, 1);
  const [row] = result.items;
  assert.equal(row.occurrences, 50);
  assert.equal(row.detail, 'Done `job_54`');
  assert.equal(row.history?.at(-1)?.detail, 'Done `job_5`');
  const aged = await notifications(s, scope, now + day, page);
  assert.equal(aged.unread, 0);
  assert.equal(aged.items[0].read, true);
  const archived = await notifications(s, scope, now + 7 * day, page);
  assert.deepEqual(archived.items, []);
  const read = await notifications(s, scope, now, {
    ...page,
    change: { action: 'readAll' },
  });
  assert.equal(read.unread, 0);
  const muted = await notifications(s, scope, now, {
    ...page,
    change: { action: 'mute', kind: 'activity' },
  });
  assert.deepEqual(muted.items, []);
  await s.people.create({ name: 'Other', roles: ['owner'] });
  await s.people.update(id, { roles: ['member'] });
  const revoked = await notifications(s, scope, now, {
    ...page,
    change: { action: 'unmute', kind: 'activity' },
  });
  assert.deepEqual(revoked.items, []);
});

it('clears stale lines inside progress batches without losing other work', async () => {
  await using t = await createTestServices();
  const { services: s, clock } = t;
  const { id } = await s.people.create({ name: 'Owner', roles: ['owner'] });
  const scope = { ...all, recipientId: id };
  await s.webChat.append({
    personId: id,
    kind: 'progress',
    direction: 'out',
    text: '📊 **Progress**\n🧠 Orchestrator east stale\nDone `job_1`\n\n_17:53 UTC_',
  });
  const pending = await notifications(s, scope, clock.now(), page);
  assert.match(pending.items[0].detail, /east stale/);
  await s.eventsLog.append('orchestrator.state', {
    data: { state: 'idle', orchestratorId: 'east' },
  });
  const current = await notifications(s, scope, clock.now(), page);
  assert.equal(current.items[0].detail, 'Done `job_1`');
});

/** @import {Services} from '../types.d.ts' */
/** @type {Record<string, { kind: string, seed: (s: Services, personId: string, now: number) => Promise<string> }>} */
const legacyOccurrences = {
  job: {
    kind: 'activity',
    async seed(s) {
      const project = await createProject(s, 'upgrade');
      const job = await s.queue.enqueue(
        { project: project.id, title: 'Completed build', prompt: 'work' },
        { by: 'test' }
      );
      const lease = await s.queue.lease({ nodeId: 'node' });
      assert.ok(lease);
      await s.queue.complete(job.id, lease.leaseToken, {});
      return `job:${job.id}succeeded0`;
    },
  },
  alert: {
    kind: 'ci',
    async seed(s) {
      const event = await s.eventsLog.append('alert', {
        data: { kind: 'ci.failed', level: 'error', text: 'Build failed' },
      });
      return `alert:${event.id}`;
    },
  },
  notice: {
    kind: 'activity',
    async seed(s, personId) {
      const post = await s.webChat.append({
        personId,
        direction: 'out',
        kind: 'notice',
        text: 'ℹ️ **Job done**\nCompleted build',
      });
      return `notice:${post.id}`;
    },
  },
  usage: {
    kind: 'activity',
    async seed(s, _, now) {
      const account = await s.accounts.create({
        label: 'test',
        provider: 'codex',
        authKind: 'api_key',
        secret: 'mock',
      });
      const resetsAt = now + 1000;
      await s.usageWindows.record({
        provider: 'codex',
        accountId: account.id,
        windows: [
          {
            kind: 'weekly',
            usedPercent: 96,
            observedAt: now,
            resetsAt,
            windowMinutes: 10080,
          },
        ],
      });
      return `usage:codex:${account.id}:weekly:${resetsAt}:false`;
    },
  },
};

for (const [source, { kind, seed }] of Object.entries(legacyOccurrences)) {
  it(`preserves the occurrence key and stored dismissal from before reclassification: ${source}`, async () => {
    await using t = await createTestServices();
    const { services: s, clock } = t;
    const person = await s.people.create({ name: 'Owner', roles: ['owner'] });
    const owner = `person:${person.id}`;
    const now = clock.now();
    const occurrence = await seed(s, person.id, now);
    const key = createHash('sha256')
      .update(occurrence)
      .digest('hex')
      .slice(0, 32);
    const options = { ...page, kind };
    const scope = { ...all, owner, recipientId: person.id };
    await s.kv.set('notifications', owner, { [key]: Number.MAX_SAFE_INTEGER });
    const hidden = await notifications(s, scope, now, options);
    assert.deepEqual(hidden.items, []);
    await s.kv.set('notifications', owner, { [key]: -1 });
    const shown = await notifications(s, scope, now, options);
    assert.deepEqual(
      shown.items.map(row => [row.key, row.read]),
      [[key, true]]
    );
  });
}

it('keeps an older development post explicitly unread across refreshes', async () => {
  await using t = await createTestServices();
  const { services: s, clock } = t;
  const { id } = await s.people.create({ name: 'Owner', roles: ['owner'] });
  const scope = { ...all, recipientId: id, owner: `person:${id}` };
  await s.webChat.append({
    personId: id,
    kind: 'progress',
    direction: 'out',
    text: 'Completed build',
    ownerOnly: true,
  });
  clock.advance(day + 1);
  const now = clock.now();
  const aged = await notifications(s, scope, now, page);
  const [row] = aged.items;
  assert.equal(row.read, true);
  await notifications(s, scope, now, {
    ...page,
    change: { action: 'unread', key: row.key },
  });
  const refreshed = await notifications(s, scope, now, page);
  assert.equal(refreshed.items[0]?.read, false);
});

it('keeps a development dismissal when a temporary archive hides it during a write', async () => {
  await using t = await createTestServices();
  const { services: s, clock } = t;
  const { id } = await s.people.create({ name: 'Owner', roles: ['owner'] });
  const scope = { ...all, recipientId: id, owner: `person:${id}` };
  await s.webChat.append({
    personId: id,
    kind: 'progress',
    direction: 'out',
    text: 'Completed build',
    ownerOnly: true,
  });
  const now = clock.now();
  const before = await notifications(s, scope, now, page);
  const dismissed = await notifications(s, scope, now, {
    ...page,
    change: { action: 'dismiss', key: before.items[0].key },
  });
  assert.deepEqual(dismissed.items, []);
  await notifications(s, scope, now + 7 * day, {
    ...page,
    change: { action: 'readAll' },
  });
  const restored = await notifications(s, scope, now, page);
  assert.deepEqual(restored.items, []);
});
