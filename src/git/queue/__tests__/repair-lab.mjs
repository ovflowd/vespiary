import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { filesAt } from './queue-lab.mjs';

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
