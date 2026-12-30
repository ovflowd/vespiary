import assert from 'node:assert/strict';

import { control } from '../control.mjs';
import { processProject } from '../processor.mjs';
import { entriesOf, lab } from './queue-lab.mjs';
import { twoConflicts } from './repair-lab.mjs';

/** @import { Lab } from './queue-lab.mjs' */
/** @import { Entry } from '../types.d.ts' */
/** @import { TestServices } from '#test/types.d.ts' */

export const models = ['claude:sonnet', 'codex', 'claude:haiku'];

export const answers = ['target one\nwork one\n', 'target two\nwork two\n'];

/** @param {Entry} e - Entry whose workers answer
 * @param {string} [verdict] - Lightweight review
 * @returns {Parameters<Lab['serve']>[0]} Model answers, different for each hunk */
export const replies =
  (e, verdict = 'APPROVED') =>
  async job => {
    if (job.title.startsWith('Lightweight review')) {
      return verdict;
    }
    if (job.metadata.hunkOnly) {
      return JSON.stringify(
        e.repair?.pending?.map(({ path, main }, i) =>
          path === 'same.mjs'
            ? `${main}work ${i + 1}\n`
            : answers[path === 'one.mjs' ? 0 : 1]
        )
      );
    }
  };

/** Drive a real replay through two conflicts, stopping before a landing.
 * @param {Lab} repo - Repository
 * @param {string} id - Entry
 * @param {string} state - Stop here
 * @param {string} [verdict] - Lightweight review
 * @returns {Promise<Entry>} Stored entry */
export async function drive(repo, id, state, verdict = 'APPROVED') {
  for (let i = 0; i < 30; i++) {
    await processProject(repo.ctx, repo.p);
    const entries = await entriesOf(repo);
    const e = entries.get(id);
    assert.ok(e);
    assert.notEqual(e.state, 'failed', e.reason);
    if (
      e.state === state ||
      (state === 'writer' && e.repair?.stage.startsWith('repairing'))
    ) {
      return e;
    }
    await repo.serve(replies(e, verdict));
  }
  return assert.fail(`Did not reach ${state}`);
}

/** Move only the target after a tested repair.
 * @param {TestServices} t - Store
 * @param {string} [mode] - Approval timing
 * @param {{start?:typeof twoConflicts,moved?:Record<string,string>,policy?:object}} [scenario] - First conflict, what the target changes next, and queue settings
 * @returns {Promise<{repo:Lab,old:Entry,waiting:Entry}>} Rebuilt entry */
export async function rebuild(
  t,
  mode = 'approved',
  { start = twoConflicts, moved = { other: 'new\n' }, policy } = {}
) {
  const standing = mode === 'standing';
  const repo = await lab(t, {
    checks: [['npm', 'test']],
    mergeMethod: 'rebase',
    repairModels: models,
    approvalMode: standing ? 'standing' : 'per-entry',
    autoLandAfterRepair: true,
    requireLightweightReview: true,
    ...policy,
  });
  const id = await start(repo);
  const old = await drive(repo, id, standing ? 'landing' : 'needs decision');
  if (mode === 'approved') {
    await control(
      repo.ctx,
      { action: 'approve', id, expected: old.base, candidate: old.candidate },
      'person:operator',
      true
    );
  }
  await repo.work('switch', '-qC', 'target', String(old.base));
  await repo.commit('target moves', moved);
  await repo.publish('HEAD');
  const waiting = await drive(repo, id, 'waiting');
  t.clock.advance(5000);
  return { repo, old, waiting };
}
