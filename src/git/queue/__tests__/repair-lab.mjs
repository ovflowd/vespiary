import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { control } from '../control.mjs';
import { entriesOf, filesAt, settle } from './queue-lab.mjs';

/** @import {Job} from '#services/types.d.ts' */
/** @import {Lab} from './queue-lab.mjs' */

export const failed = `1-${'b'.repeat(64)}`;
export const policy = { checks: [['npm', 'test']], gateRepairAttempts: 2 };

/** The checks need a file next to "bad", which only a repair adds.
 * @param {Lab} repo - Fixture
 * @param {string} [fix] - File the agent adds */
export function script(repo, fix = 'fix') {
  repo.hooks.check = async ref => {
    const files = await filesAt(repo, ref);
    return files.includes('bad') && !files.includes('fix') ? failed : 'ok';
  };
  repo.hooks.repair = async () => {
    await writeFile(join(repo.root, fix), 'repaired\n');
  };
}

/** @param {Lab} repo - Fixture
 * @returns {Promise<Job[]>} Queued work of the merge queue, oldest first */
export async function workers({ t, jobs }) {
  const rows = await t.store.all(
    "SELECT id FROM jobs WHERE created_by='merge-queue' ORDER BY id"
  );
  return Promise.all(rows.map(row => jobs.get(row.id)));
}

/**
 * @param {Lab} repo - Fixture
 * @returns {Promise<Job[]>}
 */
export const repairs = async repo => {
  const all = await workers(repo);
  return all.filter(job => job.metadata.repairFrom);
};

/** Approve the tested replacement after a review requested changes.
 * @param {Lab} repo - Queue with one active entry */
export async function approveReplacement(repo) {
  await settle(repo, async () => {
    const entries = await entriesOf(repo);
    return [...entries.values()].some(
      e => e.state === 'needs decision' && e.decisionRef
    );
  });
  const entries = await entriesOf(repo);
  const pending = [...entries.values()].find(e => e.state === 'needs decision');
  assert.ok(pending?.decisionRef);
  assert.equal(pending.unproven, pending.candidate);
  const { id, base: expected, candidate } = pending;
  await control(
    repo.ctx,
    { action: 'approve', id, expected, candidate },
    'person:operator',
    true
  );
}

/** Two approved commits that each conflict with the target.
 * @param {Lab} repo - Checkout
 * @returns {Promise<string>} Queued work */
export async function twoConflicts(repo) {
  const { commit, work, publish, submit, review } = repo;
  const start = await commit('start', {
    'one.mjs': 'one\n',
    'two.mjs': 'two\n',
  });
  await publish('HEAD');
  await commit('work on one', { 'one.mjs': 'work one\n' });
  await commit('work on two', { 'two.mjs': 'work two\n' });
  const item = await submit(start);
  await review(item);
  await work('switch', '-qC', 'target', start);
  await commit('target renames things', {
    'one.mjs': 'target one\n',
    'two.mjs': 'target two\n',
  });
  await publish('HEAD');
  return item.id;
}
