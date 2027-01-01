import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { NodeInfo, Project } from '../types.d.ts' */

const MINUTE = 60_000;
const DOWN = 'is signed out';

/** Reviews on codex, which only `spare` can run, a satellite that has been
 * silent for an hour.
 * @param {TestServices} t - Test store
 * @param {Record<string,string>} [unavailable] - What the live nodes cannot run
 * @returns {Promise<NodeInfo[]>} The nodes */
async function fleet({ services, clock }, unavailable = { codex: DOWN }) {
  const { nodes, queue, settings } = services;
  await settings.update('swarm', {
    fallbacks: ['claude'],
    review: { provider: 'codex' },
  });
  const join = async (
    /** @type {string} */ id,
    /** @type {'standalone'|'member'|'satellite'} */ role,
    /** @type {string[]} */ labels,
    /** @type {Record<string,string>} */ cannot
  ) => {
    await nodes.register({ id, name: id, role, labels, version: '1' });
    await queue.lease({ nodeId: id, unavailable: cannot });
  };
  await join('spare', 'satellite', [], { claude: DOWN });
  clock.advance(60 * MINUTE);
  await join('main', 'standalone', [], unavailable);
  await join('tagged', 'member', ['gpu'], unavailable);
  await join('extra', 'member', [], unavailable);
  const all = await nodes.list();
  return all;
}

/**
 * @param {TestServices} t - Test store
 * @param {Project} project - Reviewed project
 * @param {string} title - Job title
 * @param {Record<string,unknown>} [extra] - Job fields
 */
async function review({ services }, project, title, extra = {}) {
  await services.queue.enqueue(
    {
      project: project.id,
      title,
      prompt: 'review',
      kind: 'review',
      mode: 'ro',
      provider: 'codex',
      ...extra,
    },
    { by: 'review-autopilot' }
  );
}

/**
 * @param {TestServices} t - Test store
 * @param {() => Promise<unknown>} task - What to watch
 * @returns {Promise<string[]>} The statements it sent
 */
async function statementsOf({ store }, task) {
  const { all, get, run } = store;
  /** @type {string[]} */
  const sent = [];
  const noted = (/** @type {typeof all|typeof get|typeof run} */ query) =>
    /** @type {any} */ (
      (/** @type {string} */ sql, /** @type {any[]} */ params) => {
        sent.push(sql);
        return query(sql, params);
      }
    );
  Object.assign(store, { all: noted(all), get: noted(get), run: noted(run) });
  try {
    await task();
  } finally {
    Object.assign(store, { all, get, run });
  }
  return sent;
}

/** What one answer reads once, however many jobs and nodes ask for it. An
 * offer, in `kv`, is read for each node.
 * @param {string[]} sent - Statements
 * @param {RegExp} tables - Tables to count
 * @returns {number} How many statements read them */
const readsOf = (sent, tables) => sent.filter(sql => tables.test(sql)).length;

describe('the holds of many picked reviews', () => {
  it('read nodes, accounts and projects no more often for more of them', async () => {
    await using t = await createTestServices();
    const nodes = await fleet(t);
    const project = await createProject(t.services);
    const { queue } = t.services;
    const read = async (/** @type {number} */ count) => {
      const sent = await statementsOf(t, async () => {
        const held = await queue.holds(nodes);
        assert.deepEqual(held.reasons, { 'OpenAI Codex is signed out': count });
      });
      return readsOf(sent, /FROM (?:nodes|kv|accounts|projects)\b/);
    };
    for (let i = 0; i < 5; i++) {
      await review(t, project, `review ${i}`);
    }
    const few = await read(5);
    for (let i = 5; i < 45; i++) {
      await review(t, project, `review ${i}`);
    }
    const many = await read(45);
    assert.equal(many, few);
  });

  it('read them no more often for one job that more nodes refuse', async () => {
    await using t = await createTestServices();
    const project = await createProject(t.services);
    const { nodes, queue } = t.services;
    await fleet(t);
    await review(t, project, 'plain');
    const [job] = await queue.list();
    const read = async () => {
      const all = await nodes.list();
      const sent = await statementsOf(t, async () => {
        const hold = await queue.jobHold(job.id, all);
        assert.equal(hold, 'OpenAI Codex is signed out');
      });
      return readsOf(sent, /FROM (?:nodes|accounts|projects)\b/);
    };
    const few = await read();
    for (let i = 0; i < 6; i++) {
      const id = `more-${i}`;
      await nodes.register({ id, name: id, role: 'member', version: '1' });
      await queue.lease({ nodeId: id, unavailable: { codex: DOWN } });
    }
    const many = await read();
    assert.equal(many, few);
  });

  it('answer each job as it would be answered alone', async () => {
    await using t = await createTestServices();
    const nodes = await fleet(t);
    const { queue, projects, fileRemotes } = t.services;
    const repository = await createProject(t.services);
    await fileRemotes.create({
      name: 'web',
      kind: 'sftp',
      host: 'files.example',
      user: 'deploy',
      password: 'p',
    });
    // A satellite takes no job of such a project.
    const site = await projects.create({
      name: 'site',
      sourceKind: 'sftp',
      remote: 'web',
      source: '.',
    });

    await review(t, repository, 'other provider', { provider: 'claude' });
    await review(t, repository, 'plain');
    await review(t, repository, 'labelled', { labels: ['gpu'] });
    await review(t, repository, 'pinned', { nodeAffinity: 'main' });
    await review(t, repository, 'waited');
    await review(t, site, 'files');
    await review(t, repository, 'plain again');
    await t.store.run(
      "UPDATE jobs SET created_at = created_at - ? WHERE title = 'waited'",
      [10 * MINUTE]
    );

    const alone = /** @type {Record<string,Record<string,number>>} */ ({});
    for (const title of [
      'other provider',
      'plain again',
      'labelled',
      'pinned',
      'waited',
      'files',
    ]) {
      const held = await queue.holds(nodes, { q: title });
      alone[title] = held.reasons;
    }
    assert.deepEqual(alone, {
      'other provider': {},
      'plain again': { 'OpenAI Codex is signed out': 1 },
      labelled: {},
      pinned: {},
      waited: {},
      files: {},
    });
    const together = await queue.holds(nodes);
    assert.deepEqual(together, {
      total: 2,
      reasons: { 'OpenAI Codex is signed out': 2 },
    });
  });

  it('answer for a provider apart from the one a person set', async () => {
    await using t = await createTestServices();
    const down = { codex: DOWN, claude: DOWN };
    const nodes = await fleet(t, down);
    // A third provider to move to, unless the one that was set is waited for.
    await t.services.settings.update('swarm', { fallbacks: ['grok'] });
    const project = await createProject(t.services);
    await review(t, project, 'other provider', { provider: 'claude' });
    await review(t, project, 'plain');

    const held = await t.services.queue.holds(nodes);
    assert.deepEqual(held.reasons, {
      'Claude Code is signed out': 1,
      'OpenAI Codex is signed out': 1,
    });
  });

  for (const driver of DRIVERS) {
    it(`read their series and stops together on ${driver}`, async () => {
      await using t = await createTestServices({ driver });
      const nodes = await fleet(t);
      const project = await createProject(t.services);
      const { queue } = t.services;
      /** Two reviews of one series: one names its first job, one only its work. */
      const series = async (/** @type {number} */ n) => {
        const first = await queue.enqueue(
          { project: project.id, title: `first ${n}`, prompt: 'work' },
          { by: 'me' }
        );
        const work = await queue.enqueue(
          { project: project.id, title: `fix ${n}`, prompt: 'work' },
          { by: 'me' }
        );
        await review(t, project, `named ${n}`, { parentId: first.id });
        await review(t, project, `unnamed ${n}`, { parentId: work.id });
        await t.store.run('UPDATE jobs SET review_root = ? WHERE title = ?', [
          first.id,
          `named ${n}`,
        ]);
        await t.store.run('UPDATE jobs SET review_root = ? WHERE id = ?', [
          first.id,
          work.id,
        ]);
        await t.store.run(
          `UPDATE jobs SET state = 'succeeded', review_status = 'paused',
            review_data = ?, metadata = ? WHERE id = ?`,
          [JSON.stringify({ workId: work.id }), JSON.stringify({}), first.id]
        );
        const head = 'a'.repeat(40);
        await t.store.run(
          "UPDATE jobs SET state = 'succeeded', metadata = ? WHERE id = ?",
          [JSON.stringify({ commit: head }), work.id]
        );
        await t.store.run('UPDATE jobs SET metadata = ? WHERE title = ?', [
          JSON.stringify({ reviewCommit: head }),
          `unnamed ${n}`,
        ]);
      };
      const read = async (/** @type {number} */ count) => {
        const sent = await statementsOf(t, async () => {
          const held = await queue.holds(nodes);
          assert.deepEqual(held.reasons, { 'review series is paused': count });
          const page = await queue.page();
          const stopped = page.jobs.filter(job => job.reviewStopped);
          assert.equal(stopped.length, 1);
        });
        return sent.length;
      };
      await series(0);
      const [stopped] = await queue.list({ q: 'named 0' });
      await t.store.run(
        `INSERT INTO review_extensions (job_id, rounds, cancelled_at)
          SELECT COALESCE(review_series_id, id), 0, 1 FROM jobs WHERE id = ?`,
        [stopped.id]
      );
      const few = await read(2);
      for (let n = 1; n < 8; n++) {
        await series(n);
      }
      const many = await read(16);
      assert.equal(many, few);
    });

    it(`keep the stop of a review that leaves the queue on ${driver}`, async () => {
      await using t = await createTestServices({ driver });
      const project = await createProject(t.services);
      const { queue } = t.services;
      await review(t, project, 'stopped');
      const [{ id }] = await queue.list();
      await t.store.run(
        `INSERT INTO review_extensions (job_id, rounds, cancelled_at)
          SELECT COALESCE(review_series_id, id), 0, 1 FROM jobs WHERE id = ?`,
        [id]
      );
      const { all } = t.store;
      // The review leaves the queue after the page was read.
      t.store.all = async (sql, params) => {
        if (sql.includes('LEFT JOIN review_extensions own')) {
          await t.store.run(
            "UPDATE jobs SET state = 'cancelled' WHERE id = ?",
            [id]
          );
        }
        return all(sql, params);
      };
      const { jobs } = await queue.page();
      t.store.all = all;
      assert.equal(jobs[0].state, 'queued');
      assert.equal(jobs[0].reviewStopped, true);
    });
  }
});
