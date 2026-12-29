import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { control } from '../control.mjs';
import { forgetApprovals } from '../entry-approvals.mjs';
import { policyFor } from '../policy.mjs';
import { processProject } from '../processor.mjs';
import {
  failedAttempts,
  nextTarget,
  reviewTarget,
  vetted,
} from '../repair-policy.mjs';
import { inspectReplay } from '../repair.mjs';
import { readLane, saveLane } from '../state.mjs';
import { entriesOf, lab, shown } from './queue-lab.mjs';
import { failed, twoConflicts, workers } from './repair-lab.mjs';
import { setup } from './train-fixture.mjs';

/** @import {Lab} from './queue-lab.mjs' */
/** @import {Entry} from '../types.d.ts' */
/** @import {TestServices} from '#test/types.d.ts' */

const models = ['claude:sonnet', 'codex', 'claude:haiku'];
const answers = ['target one\nwork one\n', 'target two\nwork two\n'];

/** Drive a real replay through two conflicts, stopping before a landing.
 * @param {Lab} repo - Repository
 * @param {string} id - Entry
 * @param {string} state - Stop here
 * @param {string} [verdict] - Lightweight review
 * @returns {Promise<Entry>} Stored entry */
async function drive(repo, id, state, verdict = 'APPROVED') {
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
    await repo.serve(async job => {
      if (job.title.startsWith('Lightweight review')) {
        return verdict;
      }
      if (job.metadata.hunkOnly) {
        return JSON.stringify([
          answers[e.repair?.pending?.[0].path === 'one.mjs' ? 0 : 1],
        ]);
      }
    });
  }
  return assert.fail(`Did not reach ${state}`);
}

/** Move only the target after a tested repair.
 * @param {TestServices} t - Store
 * @param {string} [mode] - Approval timing
 * @returns {Promise<{repo:Lab,old:Entry,waiting:Entry}>} Rebuilt entry */
async function rebuild(t, mode = 'approved') {
  const standing = mode === 'standing';
  const repo = await lab(t, {
    checks: [['npm', 'test']],
    mergeMethod: 'rebase',
    repairModels: models,
    approvalMode: standing ? 'standing' : 'per-entry',
    autoLandAfterRepair: true,
    requireLightweightReview: true,
  });
  const id = await twoConflicts(repo);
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
  await repo.commit('unrelated', { other: 'new\n' });
  await repo.publish('HEAD');
  const waiting = await drive(repo, id, 'waiting');
  t.clock.advance(5000);
  return { repo, old, waiting };
}

it('recalls both rounds only after approval and asks again without Git rerere', async () => {
  await using t = await createTestServices();
  const { repo, old, waiting } = await rebuild(t);
  assert.equal(old.accepted, undefined);
  assert.deepEqual(
    waiting.accepted?.pairs.map(p => p.answer),
    answers
  );
  const e = await drive(repo, old.id, 'needs decision');
  assert.notEqual(e.candidate, old.candidate);
  assert.equal(e.approved, undefined);
  assert.equal(e.checkedHead, e.candidate);
  assert.equal(e.repair?.approved, e.candidate);
  assert.equal(e.repair?.reviewer, 'codex');
  assert.deepEqual(
    e.repair?.attempts.map(a => a.status),
    ['recalled']
  );
  assert.equal(failedAttempts(e.repair), 0);
  assert.equal(nextTarget(e.repair, 1), models[0]);
  const jobs = await workers(repo);
  assert.equal(
    jobs.filter(j => j.title.startsWith('Conflict repair')).length,
    2
  );
  assert.equal(
    jobs.filter(j => j.title.startsWith('Lightweight review')).length,
    2
  );
  const audit = await t.services.audit.list({ action: 'merge.recall' });
  assert.equal(audit.length, 2);
  assert.ok(audit.every(row => row.target === e.id));
  const view = await shown(repo, e.id);
  assert.ok(
    !('accepted' in view) && !('plain' in view) && !('pairs' in view.repair)
  );
  await assert.rejects(access(join(repo.root, '.git', 'rr-cache')), {
    code: 'ENOENT',
  });
  forgetApprovals(e, ['person:operator']);
  assert.equal(e.accepted, undefined);
});

it('does not remember checks and review alone', async () => {
  await using t = await createTestServices();
  const { repo, old, waiting } = await rebuild(t, 'unapproved');
  assert.ok(old.repair?.pairs?.length);
  assert.equal(waiting.accepted, undefined);
  await drive(repo, old.id, 'writer');
});

for (const cause of ['checks', 'review', 'missing second answer']) {
  it(`falls back once after ${cause}`, async () => {
    await using t = await createTestServices();
    const { repo, old, waiting } = await rebuild(t);
    assert.ok(waiting.accepted);
    if (cause === 'checks') {
      const base = await repo.run('rev-parse', 'main');
      repo.hooks.check = async ref => (ref === base ? 'ok' : failed);
    }
    if (cause === 'missing second answer') {
      const lane = await readLane(repo.ctx, repo.p);
      const next = structuredClone(lane);
      next.entries[0].accepted?.pairs.pop();
      await saveLane(repo.ctx, lane, next);
    }
    const e = await drive(
      repo,
      old.id,
      'waiting',
      cause === 'review' ? 'BLOCKER wrong' : 'APPROVED'
    );
    assert.equal(e.plain, e.head);
    assert.equal(e.accepted, undefined);
    assert.equal(e.approvals, undefined);
    assert.equal(e.rebases, waiting.rebases);
    assert.equal(e.repairSpent, waiting.repairSpent);
    await drive(repo, e.id, 'writer');
  });
}

it('requires a new independent review before landing on a standing grant', async () => {
  await using t = await createTestServices();
  const { repo, old } = await rebuild(t, 'standing');
  const { entry, reviews } = await repo.drain(old.id, { verdict: 'APPROVED' });
  assert.equal(entry.state, 'landed', entry.reason);
  assert.equal(reviews, 1);
  assert.ok(entry.repair && vetted(entry.repair, entry.candidate));
  assert.equal(entry.accepted, undefined);
});

it('excludes all recalled authors including family names and defaults', () => {
  const r = {
    policy: '',
    stage: 'replaying',
    report: { files: [], intent: '', hunks: [] },
    models,
    attempts: models.slice(0, 2).map((target, i) => ({
      target,
      effective: target,
      reported: i ? 'gpt-5.4' : 'claude-sonnet-4-6',
      status: 'recalled',
      id: '',
      tokens: 0,
      duration: 0,
    })),
  };
  assert.equal(reviewTarget(r), models[2]);
  assert.equal(reviewTarget({ ...r, models: models.slice(0, 2) }), undefined);
});

it('matches only the same entry, policy, range and exact hunk including context', async () => {
  await using t = await createTestServices();
  const { repo, old, waiting } = await rebuild(t);
  assert.ok(waiting.accepted);
  const { ctx, jobs, p } = repo;
  const source = await jobs.get(old.id);
  const policy = await policyFor(ctx, p);
  const all = await workers(repo);
  const job = all.find(j => j.metadata.replay && !j.metadata.answers);
  assert.ok(job);
  for (const change of [
    'head',
    'fork',
    'policy',
    'before',
    'after',
    'base',
    'incoming',
    'main',
    'path',
  ]) {
    const e = structuredClone(waiting);
    e.base = old.base;
    const replay = structuredClone(job);
    if (change === 'head' || change === 'fork' || change === 'policy') {
      assert.ok(e.accepted);
      e.accepted[change] = 'different';
    } else {
      replay.metadata.replay.hunks[0][change] = 'different';
    }
    await inspectReplay({ ctx, source, e, policy }, replay);
    assert.match(String(e.repair?.stage), /^repairing/, change);
  }
});

it('learns from the writer and discards a recalled replay under a different key', async () => {
  await using t = await createTestServices();
  const { repo, old, waiting } = await rebuild(t);
  const { ctx, jobs, p } = repo;
  const source = await jobs.get(old.id);
  const policy = await policyFor(ctx, p);
  const all = await workers(repo);
  const first = all.find(j => j.metadata.replay && !j.metadata.answers);
  const second = all.find(j => j.metadata.answers?.length === 1);
  assert.ok(first && second);
  const e = { ...waiting, base: old.base };
  const request = { ctx, source, e, policy };
  const proposed = await inspectReplay(request, first);
  assert.deepEqual(proposed, answers.slice(0, 1));
  second.metadata.replay.hunks[0].before = 'different';
  await inspectReplay(request, second);
  assert.equal(e.plain, e.head);
  assert.equal(e.repair, undefined);
});

it('keeps the reply even when the replay report claims another resolution', async () => {
  await using t = await createTestServices();
  const { add, step, finish, run, head, moved } = await setup(t, {
    checks: [['npm', 'test']],
    repairModels: models,
  });
  await add();
  await run('branch', '-f', 'main', moved);
  await step();
  const h = { path: 'a', before: '', after: '', main: 'one', incoming: 'two' };
  const replay = { files: ['a'], intent: 'both', hunks: [h] };
  await finish('INTEGRATED', { baseCommit: moved, committed: false, replay });
  await step();
  await finish('["one two"]', {
    model: 'claude-sonnet-4-6',
    repairModel: 'claude-sonnet-4-6',
  });
  await step();
  await finish('INTEGRATED', {
    baseCommit: moved,
    commit: head,
    committed: true,
    pushed: true,
    commits: 1,
    mergeBranch: 'candidate',
    replay: {
      ...replay,
      hunks: [{ ...h, resolution: 'other' }],
      comparison: 'combined',
      equivalent: false,
    },
  });
  const e = await step();
  assert.equal(e.repair?.pairs?.[0].answer, 'one two');
});

it('forgets accepted answers on grant revocation', async () => {
  await using t = await createTestServices();
  const { repo, waiting } = await rebuild(t, 'standing');
  assert.ok(waiting.accepted);
  await control(
    repo.ctx,
    { action: 'revoke', id: repo.p.id },
    'person:operator',
    true
  );
  const entries = await entriesOf(repo);
  assert.equal(entries.get(waiting.id)?.accepted, undefined);
  await drive(repo, waiting.id, 'writer');
});

it('removal drops answers and a new entry for the same head asks a writer', async () => {
  await using t = await createTestServices();
  const { repo, waiting } = await rebuild(t);
  assert.ok(waiting.accepted);
  await control(
    repo.ctx,
    { action: 'remove', id: waiting.id },
    'person:operator',
    true
  );
  const entries = await entriesOf(repo);
  assert.equal(entries.get(waiting.id)?.accepted, undefined);
  await repo.work('switch', '--detach', waiting.head);
  const other = await repo.submit(String(waiting.reviewedBase));
  await repo.review(other);
  await drive(repo, other.id, 'writer');
});
