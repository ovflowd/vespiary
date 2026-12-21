import assert from 'node:assert/strict';
import { it } from 'node:test';

import { migrate } from '#store/migrate.mjs';
import { MIGRATIONS } from '#store/migrations/index.mjs';
import { createTestStore, DRIVERS } from '#test/stores.mjs';

/** @import {Store} from '#store/types.d.ts' */

const before = MIGRATIONS.filter(m => m.id < '060_review_convergence_mode');

/**
 * Inserts a review chain root as an older version stored it.
 *
 * @param {Store} store - The store
 * @param {[string, string, string]} row - Job id, project id and review status
 * @param {Record<string, unknown>} data - Stored series
 * @returns {Promise<void>}
 */
const chain = async (store, [id, project, status], data) => {
  await store.run(
    `INSERT INTO jobs (id, project_id, title, prompt, kind, provider, mode,
       rank, state, max_attempts, created_by, created_at, updated_at,
       review_status, review_data)
     VALUES (?, ?, 'Work', 'Edit', 'agent', 'codex', 'rw', 0, 'succeeded', 1,
       'Owner', 1, 1, ?, ?)`,
    [id, project, status, JSON.stringify(data)]
  );
};

/**
 * Inserts a project with review overrides.
 *
 * @param {Store} store - The store
 * @param {string} id - Project id
 * @param {Record<string, unknown>} overrides - Provider overrides
 * @returns {Promise<void>}
 */
const project = async (store, id, overrides) => {
  await store.run(
    `INSERT INTO projects (id, name, source_kind, source, provider_overrides, created_at)
     VALUES (?, ?, 'path', '/srv/repo', ?, 0)`,
    [id, id, JSON.stringify(overrides)]
  );
};

/**
 * Reads the recorded mode of each chain.
 *
 * @param {Store} store - The store
 * @returns {Promise<Record<string, unknown>>} Mode per job id
 */
const modes = async store => {
  const rows = await store.all('SELECT id, review_data FROM jobs ORDER BY id');
  return Object.fromEntries(
    rows.map(row => [row.id, JSON.parse(String(row.review_data)).policy])
  );
};

for (const driver of DRIVERS) {
  it(`moves open chains that ran strict by default to the configured mode (${driver})`, async () => {
    await using t = await createTestStore(driver, { migrate: false });
    const { store } = t;
    await migrate(store, { migrations: before });
    await project(store, 'p_default', {});
    await project(store, 'p_strict', { review: { convergence: 'strict' } });
    const history = [{ reviewedSha: 'a'.repeat(40), blockers: ['B1'] }];
    await chain(store, ['j_fixing', 'p_default', 'fixing'], {
      workId: 'j_fixing',
      history,
      round: 2,
    });
    await chain(store, ['j_owner', 'p_default', 'needs owner'], {
      workId: 'j_owner',
      history,
    });
    await chain(store, ['j_override', 'p_strict', 'pending'], {
      workId: 'j_override',
      history: [],
    });
    await chain(store, ['j_recorded', 'p_default', 'reviewing'], {
      workId: 'j_recorded',
      history,
      policy: 'strict',
      reviewId: 'j_reviewer',
    });
    await chain(store, ['j_chosen', 'p_strict', 'fixing'], {
      workId: 'j_chosen',
      history,
      policy: 'strict',
    });
    await chain(store, ['j_converged', 'p_default', 'tie-break'], {
      workId: 'j_converged',
      history: [{ ...history[0], policy: 'strict', findings: [] }],
      policy: 'strict',
    });
    await chain(store, ['j_approved', 'p_default', 'approved'], {
      workId: 'j_approved',
      history,
    });

    const applied = await migrate(store);
    assert.deepEqual(applied.slice(0, 2), [
      '060_review_convergence_mode',
      '061_followup_actions',
    ]);
    const recorded = await modes(store);
    assert.deepEqual(recorded, {
      j_approved: 'strict',
      j_chosen: 'strict',
      j_converged: 'strict',
      j_fixing: 'converge',
      j_override: 'strict',
      j_owner: 'converge',
      j_recorded: 'converge',
    });
    const switched = await store.get(
      "SELECT review_data FROM jobs WHERE id = 'j_recorded'"
    );
    assert.equal(
      JSON.parse(String(switched?.review_data)).strictReviewId,
      'j_reviewer'
    );
    const row = await store.get(
      "SELECT review_data FROM jobs WHERE id = 'j_fixing'"
    );
    assert.deepEqual(JSON.parse(String(row?.review_data)), {
      workId: 'j_fixing',
      history,
      round: 2,
      policy: 'converge',
    });
    const repeated = await migrate(store);
    assert.deepEqual(repeated, []);
  });

  it(`keeps strict where the instance setting chose it (${driver})`, async () => {
    await using t = await createTestStore(driver, { migrate: false });
    const { store } = t;
    await migrate(store, { migrations: before });
    await store.run(
      "INSERT INTO settings (key, value, version, updated_at) VALUES ('swarm', ?, 1, 1)",
      [JSON.stringify({ review: { convergence: 'strict', maxRounds: 3 } })]
    );
    await project(store, 'p_default', {});
    await project(store, 'p_converge', {
      review: { convergence: 'converge' },
    });
    await chain(store, ['j_instance', 'p_default', 'paused'], {
      workId: 'j_instance',
      history: [],
    });
    await chain(store, ['j_project', 'p_converge', 'fix failed'], {
      workId: 'j_project',
      history: [],
    });

    await migrate(store);
    const recorded = await modes(store);
    assert.deepEqual(recorded, {
      j_instance: 'strict',
      j_project: 'converge',
    });
  });
}
