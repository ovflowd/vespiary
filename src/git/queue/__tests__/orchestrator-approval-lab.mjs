import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { processProject } from '../processor.mjs';
import { main } from './landing-rights-lab.mjs';
import { targetOf } from './merge-repo.mjs';
import { entriesOf, lab, settle } from './queue-lab.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Entry } from '../types.d.ts' */
/** @import { Lab } from './queue-lab.mjs' */

export const BEA = 'person:bea';

/** Set the project's own switch as an owner with a passkey would.
 * @param {Lab} repo - Fixture
 * @param {boolean|null} [on] - Its value */
export const allow = async ({ t, p }, on = true) => {
  await t.services.projects.setOrchestratorApproval(p.id, {
    on,
    confirmLoosening: async () => {},
  });
};

/** @param {Lab} repo - Fixture
 * @param {string} id - Person
 * @param {string[]} roles - What they may do
 * @returns {Promise<unknown>} Once stored */
export const person = ({ t }, id, roles) =>
  t.store.run(
    'INSERT INTO people (id, name, roles, created_at) VALUES (?, ?, ?, ?)',
    [id, id === 'bea' ? 'Bea' : id, JSON.stringify(roles), t.clock.now()]
  );

/** A queue where the orchestrator may approve and no standing approval is on.
 * @param {TestServices} t - Services
 * @param {object} [policy] - Queue settings
 * @returns {Promise<Lab>} It */
export const orchestrated = async (t, policy = {}) => {
  const repo = await lab(t, {
    approvalMode: 'per-entry',
    batchWaitSeconds: 0,
    ...policy,
  });
  await allow(repo);
  return repo;
};

/** @param {Lab} repo - Fixture
 * @param {Record<string,string|null>} files - New content, null to delete */
export const put = async ({ root }, files) => {
  for (const [path, text] of Object.entries(files)) {
    const file = join(root, path);
    if (text === null) {
      await rm(file);
      continue;
    }
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
  }
};

/** @param {Lab} repo - Fixture
 * @param {Record<string,string>} files - What the target holds before the work */
export const seed = async (repo, files) => {
  await repo.work('switch', '-qC', 'seed', 'origin/main');
  await put(repo, files);
  await repo.commit('seed', {});
  await repo.publish('HEAD');
};

let offered = 0;

/** Reviewed work on its own branch, put in the queue.
 * @param {Lab} repo - Fixture
 * @param {{files?:Record<string,string|null>,by?:string,review?:boolean}} [work] - What it changes, who queued it and whether it is reviewed here
 * @returns {Promise<{id:string,head:string}>} Its job */
export const offer = async (repo, work = {}) => {
  const name = `work-${offered++}`;
  const start = await targetOf(repo.t.paths.home, repo.run);
  await repo.work('fetch', '-q', 'origin');
  await repo.work('switch', '-qC', name, start);
  await put(repo, work.files ?? { [name]: `${name}\n` });
  await repo.commit(name, {});
  repo.hooks.queuedBy = work.by;
  const item = await repo.submit(start);
  repo.hooks.queuedBy = undefined;
  if (work.review !== false) {
    await repo.review(item);
  }
  return item;
};

/** @param {Lab} repo - Fixture
 * @param {string} id - Job
 * @returns {Promise<Entry>} Its entry */
export const entryOf = async (repo, id) => {
  const entries = await entriesOf(repo);
  const found = entries.get(id);
  assert.ok(found);
  return found;
};

/** @param {Lab} repo - Fixture
 * @param {...string} ids - Jobs that must land
 * @returns {Promise<void>} Once they did */
export const lands = (repo, ...ids) =>
  settle(repo, async () => {
    const entries = await entriesOf(repo);
    return ids.every(id => entries.get(id)?.state === 'landed');
  });

/** Wait until a person is asked, and give what they read.
 * @param {Lab} repo - Fixture
 * @param {string} id - Job that must wait
 * @returns {Promise<string>} The request */
export const asked = async (repo, id) => {
  await settle(repo, async () => {
    const { state, decisionRef } = await entryOf(repo, id);
    return state === 'needs decision' && Boolean(decisionRef);
  });
  const { state, decisionRef, reason } = await entryOf(repo, id);
  assert.equal(state, 'needs decision', reason ?? 'no reason');
  const request = await repo.t.services.approvals.get(String(decisionRef));
  return String(/** @type {{context?:string}} */ (request.detail).context);
};

/** Passes with their workers, until something is so.
 * @param {Lab} repo - Fixture
 * @param {number} most - Passes to run at most
 * @param {() => boolean|Promise<boolean>} [done] - Whether to stop early
 * @returns {Promise<void>} Once run */
export const work = async (repo, most, done = () => false) => {
  for (let i = 0; i < most; i++) {
    await processProject(repo.ctx, repo.p);
    await repo.serve();
    const enough = await done();
    if (enough) {
      return;
    }
  }
};

/** Nothing landed and the entry is still open.
 * @param {Lab} repo - Fixture
 * @param {string} id - Waiting job
 * @param {string} before - The target before
 * @returns {Promise<void>} Once checked */
export const kept = async (repo, id, before) => {
  const { state } = await entryOf(repo, id);
  assert.notEqual(state, 'landed');
  const tip = await main(repo);
  assert.equal(tip, before);
};

/** @param {Lab} repo - Fixture
 * @returns {Promise<number>} Requests ever filed */
export const requests = async ({ t }) => {
  const rows = await t.store.all('SELECT id FROM approvals');
  return rows.length;
};
