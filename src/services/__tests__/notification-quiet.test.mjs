import assert from 'node:assert/strict';
import { it } from 'node:test';

import { formatMessage } from '#messaging/format.mjs';
import { finish, next, setup } from '#test/review.mjs';
import { createProject, createTestServices } from '#test/services.mjs';

import { groupNotices, feedOf } from '../notification-groups.mjs';
import { item } from '../notification-sources.mjs';
import { notifications } from '../notifications.mjs';

/** @import {TestServices} from '#test/types.d.ts' */
/** @import { Item } from '../notification-sources.mjs' */

const all = { projectIds: null, owner: 'alice', admin: true };
const page = { cursor: 0, limit: 100 };
const actor = { by: 'test' };
const stale = `blocked: stale base (${'a'.repeat(40)}). Recheck work on the updated base.`;

/** @param {TestServices} t - Services
 * @param {string} [error] - Why the job that runs next fails
 * @returns {Promise<string>}
 */
const failNext = async (t, error = stale) => {
  const job = await t.services.queue.lease({ nodeId: 'node' });
  assert.ok(job);
  await t.services.queue.fail(job.id, job.leaseToken, {
    retryable: false,
    error,
  });
  return job.id;
};

/**
 * @param {TestServices} t - Services
 * @returns {Promise<string[][]>}
 */
const failures = async ({ services, clock }) => {
  const feed = await notifications(services, all, clock.now(), page);
  return feed.items
    .filter(row => row.kind === 'job')
    .map(row => [row.path, row.detail]);
};

it('closes the notice of a review with a stale base once the loop goes on', async () => {
  await using t = await createTestServices();
  const { reviews } = t.services;
  await setup(t, { autoFix: true });
  await reviews.tick();
  const review = await failNext(t);
  const open = await failures(t);
  assert.deepEqual(open, [
    [
      `/jobs/${review}`,
      'blocked: stale base (aaaaaaa). Recheck work on the updated base.',
    ],
  ]);
  await reviews.tick();
  const fixing = await failures(t);
  assert.deepEqual(fixing, []);
  await finish(t, 'refreshed', { commit: next });
  await reviews.tick();
  const reviewing = await failures(t);
  assert.deepEqual(reviewing, []);
  const again = await failNext(t, 'Reviewer crashed');
  const latest = await failures(t);
  assert.deepEqual(latest, [[`/jobs/${again}`, 'Reviewer crashed']]);
});

it('keeps the notice of a stale base that nothing continues', async () => {
  await using t = await createTestServices();
  const { reviews, jobs } = t.services;
  const root = await setup(t, { autoFix: false });
  await reviews.tick();
  const review = await failNext(t);
  await reviews.tick();
  const open = await failures(t);
  assert.equal(open[0]?.[0], `/jobs/${review}`);
  await t.store.run("UPDATE jobs SET review_status='approved' WHERE id=?", [
    root.id,
  ]);
  const saved = await jobs.get(root.id);
  assert.equal(saved.autopilot?.status, 'approved');
  const approved = await failures(t);
  assert.deepEqual(approved, []);
});

it('closes the notices of a job once a rerun of it runs or succeeds', async () => {
  await using t = await createTestServices();
  const { queue } = t.services;
  await createProject(t.services);
  const first = await queue.enqueue(
    { project: 'demo', title: 'Build', prompt: 'work' },
    actor
  );
  await failNext(t);
  const second = await queue.rerun(first.id, actor);
  const waiting = await failures(t);
  assert.deepEqual(waiting, []);
  await failNext(t, 'Runner exited');
  const failed = await failures(t);
  assert.deepEqual(failed, [[`/jobs/${second.id}`, 'Runner exited']]);
  const third = await queue.rerun(second.id, actor);
  const running = await failures(t);
  assert.deepEqual(running, []);
  await queue.cancel(third.id, actor);
  const cancelled = await failures(t);
  assert.equal(cancelled.length, 1);
});

/** @param {string} kind - Notice kind
 * @param {number} at - When
 * @returns {Item}
 */
const row = (kind, at) =>
  item(kind, `${kind}${at}`, ['Claude Code', 'mac', at, '/', 'info']);

it('keeps news apart from what needs a person, in words that read well', async () => {
  const now = Date.now();
  /**
   * @param {ReturnType<typeof row>[]} rows - Newest first
   * @returns {string | undefined}
   */
  const summary = rows => {
    const [first] = feedOf(rows, {
      state: new Map(),
      muted: new Set(),
      now,
    });
    return first.summary;
  };
  assert.equal(
    summary([row('update', now - 1), row('update', now - 2)]),
    '2 updates available'
  );
  const report = { activity: 'progress' };
  assert.equal(
    summary([
      { ...row('activity', now - 1), ...report },
      { ...row('activity', now - 2), ...report },
    ]),
    '2 progress reports in the last hour'
  );
  const parked = row('job', now - 1);
  const failure = { series: 'one', count: 1 };
  assert.equal(
    summary([
      { ...parked, failure },
      { ...row('job', now - 2), failure },
    ]),
    '2 jobs in the last hour'
  );
  const groups = groupNotices([row('update', now), parked], new Map(), now);
  assert.equal(groups.size, 2);

  await using t = await createTestServices();
  const { services: s, clock } = t;
  await s.nodes.register({
    id: 'mac',
    name: 'mac',
    role: 'member',
    version: '1',
  });
  await s.kv.set('updates', 'report:mac', {
    checkedAt: clock.now(),
    items: [
      {
        id: 'agent:claude',
        label: 'Claude Code',
        installed: '1',
        latest: '2',
        state: 'outdated',
      },
    ],
  });
  const { id } = await s.people.create({ name: 'Olga', roles: ['owner'] });
  for (const kind of /** @type {const} */ (['progress', 'info'])) {
    await s.webChat.append({
      personId: id,
      kind: kind === 'info' ? 'notice' : 'progress',
      direction: 'out',
      text: formatMessage('web', {
        kind,
        ...(kind === 'info' && { category: 'info' }),
        text: '🏁 Done `4y7`',
        at: clock.now(),
      }),
      ownerOnly: true,
    });
  }
  const feed = await notifications(
    s,
    { ...all, recipientId: id, owner: `person:${id}` },
    clock.now(),
    page
  );
  assert.equal(feed.count, 0);
  assert.ok(feed.items.every(notice => !notice.actionable));
  assert.deepEqual(feed.items.map(notice => notice.title).toSorted(), [
    '**Notice**',
    '**Progress**',
    'Claude Code',
  ]);
});

/**
 * @param {string} title - Raw title
 * @returns {string}
 */
const titleOf = title => item('job', 'x', [title, '', 0, '/']).title;

it('takes only the emoji that open a title', () => {
  for (const [raw, clean] of [
    ['⚠️ **Alert: disk**', '**Alert: disk**'],
    ['ℹ️ **Notice**', '**Notice**'],
    ['⚠ Low disk', 'Low disk'],
    ['**🚀 Deploy v2**', '**Deploy v2**'],
    ['🚨 👩‍💻 Review the page', 'Review the page'],
    [
      'Keep the ✅ and ❌ marks in the table?',
      'Keep the ✅ and ❌ marks in the table?',
    ],
    ['Fix #12 in ACME™ 2 * 3', 'Fix #12 in ACME™ 2 * 3'],
    ['🚀', '🚀'],
  ]) {
    assert.equal(titleOf(raw), clean);
  }
});
