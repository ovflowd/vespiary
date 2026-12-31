/**
 * What a restore takes from the database in use outside of projects and
 * credentials: what was seen at the Git hosts, how far setup got, which nodes
 * drain and which notes agents are given.
 */
import { insertRow } from './restore-credentials.mjs';

/** @import { Queryable, Row } from '#store/types.d.ts' */
/** @import { RunningState } from './restore-types.d.ts' */

/**
 * What a node saw at a Git host. It decides what a CI repair queues and what
 * counts as passed, and is seen again, so the backup's is not used.
 */
const OBSERVED = /** @type {const} */ ([
  'ci_watch',
  'ci_results',
  'ci_steps',
  'ci_repair_steps',
]);

const SETUP = [
  'completed',
  'wizard_step',
  'wizard_skipped',
  'wizard_completed_at',
  'wizard_completed_by',
];

/**
 * @param {Queryable} db - The database in use now
 * @returns {Promise<Pick<RunningState, 'observed' | 'setup' | 'nodes' | 'memories'>>}
 * What of it a restore keeps
 */
export const readState = async db => {
  /** @type {Record<string, Row[]>} */
  const observed = {};

  for (const table of OBSERVED) {
    observed[table] = await db.all(`SELECT * FROM ${table}`);
  }

  const setup = await db.get(`SELECT ${SETUP.join(', ')} FROM setup_state`);
  const nodes = await db.all('SELECT id, draining FROM nodes');
  const memories = await db.all('SELECT id, status, pinned FROM memories');

  return { observed, setup, nodes, memories };
};

/**
 * Keeps the status of each note, and archives the active ones that only the
 * backup has: one removed since would be told to agents again.
 *
 * @param {Queryable} db - The restored database
 * @param {Row[]} current - The notes in use
 * @returns {Promise<number>} How many were archived
 */
const keepMemories = async (db, current) => {
  const mine = new Map(current.map(row => [row.id, row]));
  const restored = await db.all('SELECT id, status FROM memories');
  let archived = 0;

  for (const { id, status } of restored) {
    const held = mine.get(id);

    if (held) {
      await db.run('UPDATE memories SET status = ?, pinned = ? WHERE id = ?', [
        held.status,
        held.pinned,
        id,
      ]);
    } else if (status !== 'archived') {
      await db.run(
        "UPDATE memories SET status = 'archived', pinned = 0 WHERE id = ?",
        [id]
      );
      archived += 1;
    }
  }

  return archived;
};

/**
 * @param {Queryable} db - The restored database, inside a transaction
 * @param {(RunningState & { inUse: boolean }) | null} current - What is in use,
 * or null where nothing can tell
 * @returns {Promise<number>} How many notes were archived
 */
export const keepState = async (db, current) => {
  const projects = await db.all('SELECT id FROM projects');
  const there = new Set(projects.map(row => row.id));

  for (const table of OBSERVED) {
    await db.run(`DELETE FROM ${table}`);

    for (const row of current?.observed[table] ?? []) {
      if (there.has(row.project_id)) {
        await insertRow(db, table, row);
      }
    }
  }

  if (!current?.inUse) {
    return 0;
  }

  if (current.setup) {
    await db.run(
      `UPDATE setup_state SET ${SETUP.map(name => `${name} = ?`).join(', ')}`,
      SETUP.map(name => current.setup?.[name] ?? null)
    );
  }

  for (const { id, draining } of current.nodes) {
    await db.run('UPDATE nodes SET draining = ? WHERE id = ?', [draining, id]);
  }

  return keepMemories(db, current.memories);
};
