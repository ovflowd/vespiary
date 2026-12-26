/** @import { Project, Job } from '#services/models.d.ts' */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';
import { FOLDER_QUEUE } from '#web/lib/folder-queue.mjs';

import { control } from '../control.mjs';
import { lanes } from '../merge.mjs';
import { digest } from '../policy.mjs';
import { tick } from '../processor.mjs';
import { readLane } from '../state.mjs';

/** @import {TestServices} from '#test/types.d.ts' */
/** @import {ModuleContext} from '#src/types.d.ts' */

const ns = 'merge.queue';
const refusal = { code: 'E_CONFLICT', message: FOLDER_QUEUE };
const sha = (/** @type {string} */ letter) => letter.repeat(40);

/** @param {TestServices} t - Scratch services
 * @param {string|null} agentUser - `executor.agentUser`
 * @returns {ModuleContext} A leader */
const leader = (t, agentUser) =>
  /** @type {ModuleContext} */ (
    /** @type {unknown} */ ({
      ...t,
      config: { executor: { agentUser } },
      log: { warn: () => {} },
      isLeader: () => true,
      verifyLeader: async () => true,
    })
  );

/** A folder project with everything set that would give a clone a queue, work of
 * a job, and a queue record that nothing should have made.
 * @param {TestServices} t - Scratch services
 * @returns {Promise<{ p: Project; job: Job; key: string; stored: { project: string; name: string; base: string; key: string; terms: string; paused: boolean; entries: { id: string; state: string; inFlight: string; head: string; candidate: string; base: string; review: string; reviewedAt: number; priority: number; depends: never[]; }[]; }; }>}
 */
async function folder(t) {
  const p = await t.services.projects.create({
    name: 'demo',
    sourceKind: 'path',
    source: '/srv/demo',
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: { mergeQueue: { enabled: true } },
  });
  const job = await t.services.queue.enqueue(
    { project: p.id, title: 'Work', prompt: 'Do it' },
    { by: 'person:someone' }
  );
  const key = `queue:${digest(JSON.stringify([p.id, p.source, 'main']))}`;
  const stored = {
    project: p.id,
    name: p.name,
    base: 'main',
    key,
    terms: 'old',
    paused: false,
    entries: [
      {
        id: job.id,
        state: 'landing',
        inFlight: 'gone',
        head: sha('a'),
        candidate: sha('b'),
        base: sha('c'),
        review: 'j_review',
        reviewedAt: 1,
        priority: 0,
        depends: [],
      },
    ],
  };
  await t.services.kv.set(ns, key, stored);
  return { p, job, key, stored };
}

/**
 * @param {TestServices} t - Scratch services
 * @returns {Promise<number>}
 */
const jobCount = async t => {
  const row = await t.store.get('SELECT COUNT(*) AS total FROM jobs');
  return Number(row?.total);
};

for (const agentUser of ['vespiary-agent', null]) {
  describe(`folder project, agent user ${agentUser ?? 'none'}`, () => {
    it('refuses every queue command with the reason', async () => {
      await using t = await createTestServices();
      const ctx = leader(t, agentUser);
      const { p, job } = await folder(t);
      for (const action of /** @type {const} */ ([
        'add',
        'approve',
        'retry',
        'fix',
        'inspect',
        'reconcile',
        'up',
        'remove',
      ])) {
        const refused = control(ctx, { action, id: job.id }, 'owner', true);
        await assert.rejects(refused, refusal, action);
      }
      for (const action of /** @type {const} */ ([
        'pause',
        'resume',
        'grant',
        'automatic',
        'retry-failed',
        'remove-failed',
      ])) {
        const refused = control(ctx, { action, id: p.id }, 'owner', true);
        await assert.rejects(refused, refusal, action);
      }
      // The call that a review decision to land makes, without a config.
      const decision = readLane({ services: t.services }, p, undefined, {
        autopilot: true,
      });
      await assert.rejects(decision, refusal);
      const jobs = await jobCount(t);
      assert.equal(jobs, 1);
    });

    it('starts nothing for stored entries or reviewed work', async () => {
      await using t = await createTestServices();
      const ctx = leader(t, agentUser);
      const { p, job, key, stored } = await folder(t);
      await t.services.kv.set('merge.reviews', '1-j_review', {
        project: p.id,
        id: job.id,
        head: sha('a'),
        review: 'j_review',
      });
      await tick(ctx);
      const kept = await t.services.kv.get(ns, key);
      assert.deepEqual(kept, stored);
      const waiting = await t.services.kv.keys('merge.reviews');
      assert.deepEqual(waiting, []);
      const queues = await lanes(ctx);
      assert.deepEqual(queues, []);
      const jobs = await jobCount(t);
      assert.equal(jobs, 1);
    });
  });
}

it('leaves the queue of a cloned project as it was', async () => {
  await using t = await createTestServices();
  const ctx = leader(t, 'vespiary-agent');
  const p = await t.services.projects.create({
    name: 'clone',
    sourceKind: 'git',
    source: 'https://example.test/o/clone.git',
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: { mergeQueue: { enabled: true } },
  });
  await control(ctx, { action: 'pause', id: p.id }, 'owner', true);
  const [lane] = await lanes(ctx);
  assert.equal(lane.project, p.id);
  assert.equal(lane.paused, true);
});
