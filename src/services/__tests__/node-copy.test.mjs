/** @import { TestContext } from 'node:test' */
/** @import { TestServices } from '#test/types.d.ts' */
/** @import { NodeCopy, NodeInfo } from '#services/types.d.ts' */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  COPY_BYTES,
  COPY_OPEN_JOBS,
  COPY_PROJECTS,
  COPY_RECENT_MS,
} from '#cluster/constants.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { fitCopy } from '../node-copy.mjs';

const NODE = 'n_copy';
/** In every column a node must never get. */
const MARK = 'NEVER_ON_A_NODE';
const TOKEN = `ghp_${'a1B2'.repeat(9)}`;
const OWN_KEYS = [
  'createdAt',
  'finishedAt',
  'here',
  'id',
  'kind',
  'priority',
  'projectId',
  'startedAt',
  'state',
  'title',
];
const WAITING_KEYS = ['id', 'kind', 'priority', 'projectId', 'state'];

/**
 * @typedef {Pick<TestServices, 'services' | 'store' | 'clock'> & {
 *   node: NodeInfo,
 *   project: (name: string) => Promise<string>,
 *   queue: (on?: string, more?: Record<string, unknown>) => Promise<string>,
 *   hold: (title: string, on?: string) => Promise<{ id: string, leaseToken: string }>,
 *   ran: (title: string, on?: string) => Promise<string>,
 *   copy: () => Promise<NodeCopy>,
 *   change: (id: string, set: string, ...values: (string | number | null)[]) => Promise<unknown>,
 * }} Lead
 */

/** A lead's services and what a node does there.
 * @param {TestContext} t - Cleanup
 * @param {string} driver - The database
 * @returns {Promise<Lead>} The services, a node and ways to fill the queue
 */
const lead = async (t, driver) => {
  const fixture = await createTestServices({
    driver: /** @type {'sqlite' | 'postgres'} */ (driver),
  });
  t.after(() => fixture.cleanup());
  const { services, store, clock } = fixture;
  const node = /** @type {NodeInfo} */ (
    /** @type {unknown} */ ({
      id: NODE,
      capabilities: ['agents'],
      labels: [],
      stats: { agentUser: true },
    })
  );

  /** @param {string} name - A git project, since no node gets a file project
   * @returns {Promise<string>} Its id */
  const project = async name => {
    await createProject(services, name);
    await store.run("UPDATE projects SET source_kind = 'git' WHERE name = ?", [
      name,
    ]);
    const found = await store.get('SELECT id FROM projects WHERE name = ?', [
      name,
    ]);

    return String(found?.id);
  };
  /** @param {string} [on] - The project
   * @param {Record<string, unknown>} [more] - Job fields
   * @returns {Promise<string>} The queued job's id */
  const queue = async (on = 'demo', more = {}) => {
    const job = await services.queue.enqueue(
      {
        project: on,
        title: 'a job',
        prompt: MARK,
        provider: 'claude',
        ...more,
      },
      { by: 'test' }
    );

    return job.id;
  };
  /** @param {string} title - A job the node then holds
   * @param {string} [on] - The project
   * @returns {Promise<{ id: string, leaseToken: string }>} Its lease */
  const hold = async (title, on = 'demo') => {
    await queue(on, { title, priority: 100 });
    const job = await services.queue.lease({ nodeId: NODE, capacity: 500 });
    assert.equal(job?.title, title);
    assert.ok(job?.leaseToken);

    return { id: job.id, leaseToken: job.leaseToken };
  };
  /** @param {string} title - A job the node then ran
   * @param {string} [on] - The project
   * @returns {Promise<string>} Its id */
  const ran = async (title, on = 'demo') => {
    const job = await hold(title, on);
    await services.queue.complete(job.id, job.leaseToken, {
      exitCode: 0,
      resultSummary: MARK,
      resultText: MARK,
    });

    return job.id;
  };
  /** @returns {Promise<NodeCopy>} What the node gets now */
  const copy = () => services.nodeCopies.for(node);
  /** @param {string} id - A job
   * @param {string} set - Columns, as SQL
   * @param {(string | number | null)[]} values - Their values
   * @returns {Promise<unknown>} When it is saved */
  const change = (id, set, ...values) =>
    store.run(`UPDATE jobs SET ${set} WHERE id = ?`, [...values, id]);

  await project('demo');

  return {
    services,
    store,
    clock,
    node,
    project,
    queue,
    hold,
    ran,
    copy,
    change,
  };
};

/** @param {NodeCopy} copy - What a node got
 * @param {string} id - A job
 * @returns {NodeCopy['jobs'][number] | undefined} Its row of it */
const jobOf = (copy, id) => copy.jobs.find(job => job.id === id);

for (const driver of DRIVERS) {
  describe(`${driver} node copy`, () => {
    it('holds only the listed fields, and no title of a job that waits', async t => {
      const { store, hold, ran, queue, copy, change } = await lead(t, driver);
      const held = await hold(`held with ${TOKEN}`);
      const done = await ran('done here');
      const waiting = await queue('demo', { title: MARK });
      for (const id of [held.id, done, waiting]) {
        await change(
          id,
          `prompt = ?, result_summary = ?, error = ?, branch = ?, base_ref = ?,
           created_by = ?, metadata = ?, model = ?, effort = ?, lease_token = ?`,
          MARK,
          MARK,
          MARK,
          MARK,
          MARK,
          MARK,
          JSON.stringify({ note: MARK }),
          MARK,
          MARK,
          MARK
        );
      }
      await store.run(
        'UPDATE projects SET source = ?, default_branch = ?, setup_command = ?, provider_overrides = ?',
        [MARK, MARK, MARK, JSON.stringify({ note: MARK })]
      );

      const got = await copy();
      const text = JSON.stringify(got);

      assert.ok(!text.includes(MARK), text);
      assert.ok(!text.includes(TOKEN), text);
      assert.deepEqual(
        got.projects.map(({ name, ...rest }) => [name, Object.keys(rest)]),
        [['demo', ['id']]]
      );
      assert.deepEqual(
        Object.keys(jobOf(got, held.id) ?? {}).toSorted(),
        OWN_KEYS
      );
      assert.match(String(jobOf(got, held.id)?.title), /^held with /);
      assert.equal(jobOf(got, done)?.title, 'done here');
      assert.equal(jobOf(got, done)?.state, 'succeeded');
      assert.deepEqual(
        Object.keys(jobOf(got, waiting) ?? {}).toSorted(),
        WAITING_KEYS
      );
      assert.equal(got.cut, false);
    });

    it('leaves out other projects, other nodes and jobs it cannot take', async t => {
      const { queue, ran, hold, copy, change, project, store } = await lead(
        t,
        driver
      );
      const other = await project('elsewhere');
      const files = await project('shared-files');
      const inFiles = await ran('file job', 'shared-files');
      await store.run("UPDATE projects SET source_kind = 'sftp' WHERE id = ?", [
        files,
      ]);
      const mine = await ran('mine');
      const theirs = await hold('of another node');
      await change(theirs.id, "lease_node = 'n_other'");
      const unrelated = await queue('elsewhere');
      const pinned = await queue();
      await change(pinned, "node_affinity = 'n_other'");
      const pinnedHere = await queue();
      await change(pinnedHere, 'node_affinity = ?', NODE);
      const labelled = await queue();
      await change(labelled, `labels = '["gpu"]'`);
      const parked = await queue();
      await change(parked, "state = 'parked'");
      const free = await queue();

      const got = await copy();

      assert.deepEqual(
        got.projects.map(p => p.name),
        ['demo']
      );
      assert.ok(!JSON.stringify(got).includes(other));
      assert.deepEqual(
        got.jobs.map(job => job.id).toSorted(),
        [mine, pinnedHere, free].toSorted()
      );
      const out = [inFiles, theirs.id, unrelated, pinned, labelled, parked];
      for (const id of out) {
        assert.equal(jobOf(got, id), undefined);
      }
    });

    it('gives no waiting jobs without an agent user, and nothing without agents', async t => {
      const { ran, queue, copy, node } = await lead(t, driver);
      const mine = await ran('mine');
      const waiting = await queue();
      const before = await copy();
      assert.ok(jobOf(before, waiting));

      // A node's own word, and only true counts.
      for (const stats of [{ agentUser: false }, { agentUser: 'yes' }, {}]) {
        node.stats = stats;
        const got = await copy();
        assert.deepEqual(
          got.jobs.map(job => job.id),
          [mine]
        );
      }

      node.stats = { agentUser: true };
      node.capabilities = ['files'];
      const none = await copy();
      assert.deepEqual(none, { projects: [], jobs: [], cut: false });
    });

    it('names no waiting job of a provider the node never runs', async t => {
      const { ran, queue, copy, change, node } = await lead(t, driver);
      const mine = await ran('mine');
      const cloud = await queue();
      const local = await queue();
      await change(local, "provider = 'ollama'");
      node.platform = 'darwin';

      const mac = await copy();
      assert.deepEqual(
        mac.jobs.map(job => job.id).toSorted(),
        [mine, local].toSorted()
      );

      node.platform = 'linux';
      const linux = await copy();
      assert.ok(jobOf(linux, cloud));
      assert.ok(jobOf(linux, local));
    });

    it('drops a project a week after its last job here, and one that was removed', async t => {
      const { ran, copy, project, services, clock } = await lead(t, driver);
      await project('old');
      await project('gone');
      await ran('old one', 'old');
      clock.advance(COPY_RECENT_MS - 1000);
      const gone = await ran('gone one', 'gone');
      const all = await copy();
      assert.deepEqual(all.projects.map(p => p.name).toSorted(), [
        'gone',
        'old',
      ]);

      clock.advance(2000);
      const week = await copy();
      assert.deepEqual(
        week.projects.map(p => p.name),
        ['gone']
      );

      await services.jobs.removeOne(gone, { by: 'test' });
      const none = await copy();
      assert.deepEqual(none, { projects: [], jobs: [], cut: false });
    });

    it('tells a node added under the id of a removed one nothing old', async t => {
      const { ran, copy, services, clock } = await lead(t, driver);
      const join = () =>
        services.nodes.register({
          id: NODE,
          name: 'worker',
          role: 'satellite',
          version: '1.0.0',
        });
      await join();
      clock.advance(1000);
      const old = await ran('what the first one ran');
      const before = await copy();
      assert.ok(jobOf(before, old));

      await services.nodes.remove(NODE, { by: 'test' });
      clock.advance(1000);
      await join();
      const after = await copy();

      assert.deepEqual(after, { projects: [], jobs: [], cut: false });
    });

    it('cuts open jobs and projects at their limits and says so', async t => {
      const { ran, queue, copy, project, store, change } = await lead(
        t,
        driver
      );
      const mine = await ran('mine');
      for (let i = 0; i < COPY_OPEN_JOBS; i += 1) {
        await queue();
      }
      const full = await copy();
      assert.equal(full.jobs.length, COPY_OPEN_JOBS + 1);
      assert.equal(full.cut, false);

      const late = await queue('demo', { priority: -10 });
      const over = await copy();
      assert.equal(over.jobs.length, COPY_OPEN_JOBS + 1);
      assert.equal(jobOf(over, late), undefined);
      assert.ok(jobOf(over, mine));
      assert.equal(over.cut, true);

      await store.run("DELETE FROM jobs WHERE state = 'queued'");
      for (let i = 0; i <= COPY_PROJECTS; i += 1) {
        const id = await project(`p${i}`);
        const job = await ran(`job ${i}`);
        await change(job, 'project_id = ?', id);
      }
      const many = await copy();
      assert.equal(many.projects.length, COPY_PROJECTS);
      assert.equal(many.cut, true);
      const kept = new Set(many.projects.map(p => p.id));
      assert.ok(many.jobs.every(job => kept.has(job.projectId)));
    });
  });
}

// A node's whole history grows without end, a week of finished jobs does not.
it('reads what a node ran by finish time, not all it ever ran', async t => {
  const { store, ran, copy } = await lead(t, 'sqlite');
  await ran('mine');
  /** @type {{ sql: string, params: any[] }[]} */
  const reads = [];
  const { all } = store;
  store.all = (sql, params = []) => {
    reads.push({ sql, params });

    return all(sql, params);
  };
  await copy();
  store.all = all;
  const finished = reads.filter(({ sql }) => /finished_at >= \?/.test(sql));
  assert.equal(finished.length, 2);

  for (const { sql, params } of finished) {
    const steps = await store.all(`EXPLAIN QUERY PLAN ${sql}`, params);
    const plan = steps.map(step => step.detail).join('\n');
    assert.match(plan, /jobs_finished \(state=\? AND finished_at>\?\)/);
  }
});

it('drops the last jobs of a copy that would be too large', () => {
  const job = {
    id: 'j',
    projectId: 'p',
    title: 'é'.repeat(200),
    kind: 'work',
    state: 'queued',
    priority: 0,
  };
  const small = { projects: [], jobs: [job], cut: false };
  assert.equal(fitCopy(small), small);

  const jobs = Array.from({ length: 1000 }, (_, i) => ({ ...job, id: `${i}` }));
  const fitted = fitCopy({ projects: [], jobs, cut: false });
  assert.ok(Buffer.byteLength(JSON.stringify(fitted)) <= COPY_BYTES);
  assert.ok(fitted.jobs.length > 100);
  assert.deepEqual(fitted.jobs, jobs.slice(0, fitted.jobs.length));
  assert.equal(fitted.cut, true);
});
