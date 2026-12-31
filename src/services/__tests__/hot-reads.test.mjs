/** @import { Job } from '../types.d.ts' */

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createProject, createTestServices } from '#test/services.mjs';

import { notifications } from '../notifications.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Row, SqlValue } from '#store/types.d.ts' */
/** @import { VespiaryEvent } from '../../core/types.js' */

const actor = { by: 'test' };
const all = { projectIds: null, owner: 'alice', admin: true };

/**
 * Runs `task` and keeps its reads with the rows each one returned.
 *
 * @param {TestServices} t - The services
 * @param {() => Promise<unknown>} task - The reads to watch
 * @returns {Promise<{ sql: string, params: SqlValue[], rows: Row[] }[]>}
 */
const readsOf = async ({ store }, task) => {
  /** @type {{ sql: string, params: SqlValue[], rows: Row[] }[]} */
  const reads = [];
  const { all: many, get: one } = store;
  store.all = async (sql, params = []) => {
    const rows = await many(sql, params);
    reads.push({ sql, params, rows });
    return rows;
  };
  store.get = async (sql, params = []) => {
    const row = await one(sql, params);
    reads.push({ sql, params, rows: row ? [row] : [] });
    return row;
  };
  try {
    await task();
  } finally {
    Object.assign(store, { all: many, get: one });
  }
  return reads;
};

/**
 * The query plan of the one read that matches.
 *
 * @param {TestServices} t - The services
 * @param {() => Promise<unknown>} task - The reads to watch
 * @param {RegExp} pattern - Its statement
 * @returns {Promise<string>} Its steps, one per line
 */
const planOf = async (t, task, pattern) => {
  const reads = await readsOf(t, task);
  const read = reads.find(({ sql }) => pattern.test(sql));
  assert.ok(read, `no read matches ${pattern}`);
  const steps = await t.store.all(
    `EXPLAIN QUERY PLAN ${read.sql}`,
    read.params
  );
  return steps.map(step => step.detail).join('\n');
};

/** One equality that a whole project or every review shares. */
const BROAD = /\((?:project_id|relation|kind)=\?\)/;

/**
 * @param {TestServices} t - The services
 * @param {Partial<Parameters<TestServices['services']['queue']['enqueue']>[0]>} [input] - Job fields
 * @returns {Promise<Job>}
 */
const enqueue = (t, input) =>
  t.services.queue.enqueue(
    { project: 'demo', title: 'work', prompt: 'edit', ...input },
    actor
  );

/**
 * @param {TestServices} t - The services
 * @returns {Promise<{ root: Job, fix: Job, review: Job }>}
 */
const reviewed = async t => {
  const root = await enqueue(t, { branch: 'vespiary/one', mode: 'rw' });
  await t.store.run(
    "UPDATE jobs SET state='succeeded', finished_at=1, review_status='approved', review_data='{}' WHERE id=?",
    [root.id]
  );
  const fix = await enqueue(t, { branch: 'vespiary/one-r2', mode: 'rw' });
  const review = await enqueue(t, { kind: 'review', parentId: fix.id });
  await t.store.run('UPDATE jobs SET review_root=? WHERE id IN (?, ?)', [
    root.id,
    fix.id,
    review.id,
  ]);
  return { root, fix, review };
};

it('finds the rounds of a review series through its root', async () => {
  await using t = await createTestServices();
  await createProject(t.services);
  const { root, review } = await reviewed(t);
  const plan = await planOf(
    t,
    () => t.services.jobs.get(root.id),
    /WHERE j\.review_root=\?/
  );
  assert.match(plan, /jobs_review_root \(review_root=\? AND project_id=\?\)/);
  assert.doesNotMatch(plan, BROAD);
  const job = await t.services.jobs.get(root.id);
  assert.deepEqual(
    job.relatedJobs?.map(({ id, type }) => [id, type]),
    [[review.id, 'reviewOf']]
  );
});

it('finds the latest round of a branch through its name', async () => {
  await using t = await createTestServices();
  await createProject(t.services);
  const { root, fix } = await reviewed(t);
  await enqueue(t, { branch: 'vespiary/one-other', mode: 'rw' });
  await enqueue(t, { branch: 'vespiary/one0-r3', mode: 'rw' });
  const plan = await planOf(
    t,
    () => t.services.jobs.latestRound(root),
    /kind = 'agent'/
  );
  assert.match(
    plan,
    /jobs_branch \(project_id=\? AND branch>\? AND branch<\?\)/
  );
  const latest = await t.services.jobs.latestRound(root);
  assert.equal(latest.id, fix.id);
});

it('picks the finished jobs of the inbox in index order', async () => {
  await using t = await createTestServices();
  await createProject(t.services);
  const { root } = await reviewed(t);
  const child = await enqueue(t, { title: 'child', parentId: root.id });
  await t.store.run(
    "UPDATE jobs SET state='succeeded', finished_at=2 WHERE id=?",
    [child.id]
  );
  await t.store.run('DELETE FROM job_relations');
  await t.store.run(
    "INSERT INTO job_relations VALUES (?, ?, 'parent', 'x', 'r', 1)",
    [child.id, root.id]
  );
  /**
   * Reads the finished jobs.
   * @returns {ReturnType<typeof t.services.jobs.notices>}
   */
  const read = () =>
    t.services.jobs.notices({ projectIds: null, finished: true });
  const plan = await planOf(t, read, /state = 'succeeded'/);
  assert.match(plan, /jobs_finished \(state=\?\)/);
  assert.doesNotMatch(plan, BROAD);
  const notices = await read();
  assert.deepEqual(
    notices.map(({ id, origin }) => [id, origin]),
    [
      [child.id, 'work'],
      [root.id, null],
    ]
  );
});

it('looks up what followed each failed job through an index', async () => {
  await using t = await createTestServices();
  await createProject(t.services);
  await reviewed(t);
  const plan = await planOf(
    t,
    () => t.services.jobs.notices({ projectIds: null }),
    /later\.review_root/
  );
  assert.match(plan, /later USING INDEX jobs_review_root \(review_root=\?/);
  assert.match(plan, /f USING .*job_related \(related_id=\? AND relation=\?\)/);
  assert.doesNotMatch(plan, /SCAN (?:later|root|f|r)\b/);
  assert.doesNotMatch(plan, BROAD);
});

it('finds the newest event of a subject without walking its type', async () => {
  await using t = await createTestServices();
  const plan = await planOf(
    t,
    () => t.services.eventsLog.latest('node.tunnel', { subjectId: 'n1' }),
    /FROM events/
  );
  assert.match(plan, /events_type_subject \(type=\? AND subject_id=\?\)/);
});

it('loads only the unacknowledged jobs in full', async () => {
  await using t = await createTestServices();
  await createProject(t.services);
  const ids = [];
  for (let i = 0; i < 4; i++) {
    const job = await enqueue(t);
    ids.push(job.id);
    await t.store.run(
      "UPDATE jobs SET state='succeeded', finished_at=? WHERE id=?",
      [i + 1, job.id]
    );
  }
  await t.services.jobs.ack(ids.slice(1, 3), actor);
  /** @type {string[]} */
  let open = [];
  const reads = await readsOf(t, async () => {
    const jobs = await t.services.jobs.unacked();
    open = jobs.map(job => job.id);
  });
  assert.deepEqual(open, [ids[3], ids[0]]);
  const full = reads.flatMap(({ rows }) => rows.filter(row => 'prompt' in row));
  assert.equal(full.length, 2);
});

it('reads the inbox with the same number of queries for any number of alerts', async () => {
  await using t = await createTestServices();
  const project = await createProject(t.services);
  /** @param {number} n - Alerts to add, each about its own job */
  const alerts = async n => {
    for (let i = 0; i < n; i++) {
      const job = await enqueue(t);
      await t.services.eventsLog.append('alert', {
        subject: { kind: 'job', id: job.id },
        data: { level: 'error', kind: 'job', text: `failed ${i}` },
      });
    }
  };
  /**
   * Reads the inbox.
   * @returns {ReturnType<typeof notifications>}
   */
  const inbox = () =>
    notifications(t.services, all, t.clock.now(), { cursor: 0, limit: 100 });
  await alerts(2);
  await inbox();
  const few = await readsOf(t, inbox);
  await alerts(20);
  const many = await readsOf(t, inbox);
  assert.equal(many.length, few.length);
  const { items } = await inbox();
  const shown = items.filter(item => item.kind === 'alert');
  assert.equal(shown.length, 22);
  assert.ok(shown.every(item => item.projectId === project.id));
});

it('scrubs a stored event once and again when its row changes', async test => {
  await using t = await createTestServices();
  await t.services.eventsLog.append('alert', {
    data: { level: 'warn', kind: 'disk', text: 'marker' },
  });
  /**
   * Reads the newest alert.
   * @returns {Promise<VespiaryEvent>}
   */
  const read = async () => {
    const [event] = await t.services.eventsLog.recent({ types: ['alert'] });
    return /** @type {NonNullable<typeof event>} */ (event);
  };
  const first = await read();
  first.data.resolved = true;
  const parse = test.mock.method(JSON, 'parse');
  const second = await read();
  assert.equal(second.data.resolved, undefined);
  assert.equal(second.data.text, 'marker');
  assert.equal(
    parse.mock.calls.filter(call =>
      String(call.arguments[0]).includes('marker')
    ).length,
    0
  );
  await t.store.run('UPDATE events SET data = ? WHERE id = ?', [
    '{"text":"Bearer dummy123"}',
    first.id,
  ]);
  const third = await read();
  assert.equal(third.data.text, 'Bearer [redacted]');
});

it('looks up failures only for the jobs of the inbox page that failed', async () => {
  await using t = await createTestServices();
  await createProject(t.services);
  const first = await enqueue(t);
  const again = await enqueue(t);
  const held = await enqueue(t);
  await t.store.run("UPDATE jobs SET state='failed' WHERE id IN (?, ?)", [
    first.id,
    again.id,
  ]);
  await t.store.run("UPDATE jobs SET state='parked' WHERE id=?", [held.id]);
  await t.store.run(
    "INSERT INTO job_relations VALUES (?, ?, 'retryOf', 'x', 'r', 1)",
    [again.id, first.id]
  );
  for (const type of ['job.failed', 'job.failed', 'job.parked', 'job.done']) {
    await t.services.eventsLog.append(type, {
      subject: { kind: 'job', id: again.id },
      data: {},
    });
  }
  /**
   * Reads the jobs that need attention.
   * @returns {ReturnType<typeof t.services.jobs.notices>}
   */
  const read = () => t.services.jobs.notices({ projectIds: null });
  const plan = await planOf(t, read, /AS failures/);
  assert.match(plan, /events_type_subject \(type=\? AND subject_id=\?\)/);
  assert.match(plan, /SEARCH r USING COVERING INDEX \S+ \(job_id=\?\)/);
  assert.doesNotMatch(plan, BROAD);
  const notices = await read();
  assert.deepEqual(
    new Map(notices.map(job => [job.id, [job.series, job.failures]])),
    new Map([
      [held.id, [held.id, 1]],
      [again.id, [first.id, 2]],
      [first.id, [first.id, 1]],
    ])
  );
});

it('reads only the projects of alerts the inbox still shows, and survives a bad one', async () => {
  await using t = await createTestServices();
  const { eventsLog } = t.services;
  await createProject(t.services);
  const broken = await createProject(t.services, 'broken');
  /** @param {string} project - Whose job it is about
   * @param {string} text - What happened
   * @returns {Promise<string>}
   */
  const alert = async (project, text) => {
    const job = await enqueue(t, { project });
    await eventsLog.append('alert', {
      subject: { kind: 'job', id: job.id },
      data: { level: 'error', kind: 'job', text },
    });
    return job.id;
  };
  await alert('demo', 'old');
  t.clock.advance(2 * 86_400_000);
  const recent = await alert('demo', 'recent');
  const bad = await alert('broken', 'bad');
  await t.store.run('UPDATE projects SET provider_overrides=? WHERE id=?', [
    '{"mergeQueue":{"checks":1}}',
    broken.id,
  ]);
  const before = t.eventsOf('alert').length;
  /** @type {{ kind: string, path: string }[]} */
  let shown = [];
  const reads = await readsOf(t, async () => {
    const page = { cursor: 0, limit: 100 };
    const { items } = await notifications(t.services, all, t.clock.now(), page);
    shown = items.filter(item => item.kind === 'alert');
  });
  const asked = reads.filter(({ sql }) =>
    /SELECT id,project_id FROM/.test(sql)
  );
  assert.deepEqual(
    asked.map(({ params }) => params.toSorted()),
    [[recent, bad].toSorted()]
  );
  assert.deepEqual(
    shown.map(item => item.path),
    ['/logs', `/jobs/${recent}`]
  );
  assert.equal(t.eventsOf('alert').length, before, 'reading raises no alert');
});

it('finds the fix that a waiting job continues by its id at each lease', async () => {
  await using t = await createTestServices();
  await createProject(t.services);
  const plan = await planOf(
    t,
    () => t.services.queue.lease({ nodeId: 'node' }),
    /j\.followup_wait_for/
  );
  // By project and state it would read every finished job of the project.
  assert.match(plan, /SEARCH r USING INDEX sqlite_autoindex_jobs_1 \(id=\?\)/);
  assert.doesNotMatch(plan, /jobs_project/);
});
