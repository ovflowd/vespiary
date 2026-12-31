import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { MINUTE_MS } from '#core/constants.mjs';
import { createTestServices } from '#test/services.mjs';

import { requiredContexts } from '../../required-ci.mjs';
import { MERGE_QUEUE_ACTOR, QUEUE_NAMESPACE } from '../constants.mjs';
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
/** @import {Attempt,Entry} from '../types.d.ts' */
/** @import {TestServices} from '#test/types.d.ts' */

const models = ['claude:sonnet', 'codex', 'claude:haiku'];
const answers = ['target one\nwork one\n', 'target two\nwork two\n'];

/** @param {Entry} e - Entry whose workers answer
 * @param {string} [verdict] - Lightweight review
 * @returns {Parameters<Lab['serve']>[0]} Model answers, different for each hunk */
const replies =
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
    await repo.serve(replies(e, verdict));
  }
  return assert.fail(`Did not reach ${state}`);
}

/** Move only the target after a tested repair.
 * @param {TestServices} t - Store
 * @param {string} [mode] - Approval timing
 * @param {{start?:typeof twoConflicts,moved?:Record<string,string>,policy?:object}} [scenario] - First conflict, what the target changes next, and queue settings
 * @returns {Promise<{repo:Lab,old:Entry,waiting:Entry}>} Rebuilt entry */
async function rebuild(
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
  assert.deepEqual(
    view.repair.attempts.map((/** @type {Attempt} */ a) => a.status),
    ['recalled']
  );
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

it('rebuilds a refused follower once while the entry in front is checked', async () => {
  await using t = await createTestServices();
  const { repo, old, waiting } = await rebuild(t, 'approved', {
    policy: { preparationConcurrency: 2 },
  });
  const { ctx, p } = repo;
  const { id } = old;
  await repo.work('switch', '-qC', 'other', String(waiting.reviewedBase));
  await repo.commit('other', { third: 'x\n' });
  const other = await repo.submit(String(waiting.reviewedBase));
  await repo.review(other);
  // A failed landing that someone retries keeps the answers without a delay.
  const lane = await readLane(ctx, p);
  const next = structuredClone(lane);
  delete next.entries[0].retryAt;
  next.entries.reverse();
  await saveLane(ctx, lane, next);
  let e;
  for (let i = 0; i < 12; i++) {
    await processProject(ctx, p);
    const entries = await entriesOf(repo);
    e = entries.get(id);
    if (e?.plain && e.repair) {
      break;
    }
    await repo.serve(
      async job =>
        job.title.startsWith('Lightweight review')
          ? 'BLOCKER wrong'
          : undefined,
      job => !job.metadata.mergeHead && !job.metadata.hunkOnly
    );
  }
  assert.equal(e?.stackedOn, other.id);
  assert.equal(e.accepted, undefined);
  assert.equal(e.repair?.cheap, undefined);
  assert.match(String(e.repair?.stage), /^repairing/);
  assert.equal(
    e.history?.filter(line => line.startsWith('Rebuilding without')).length,
    1
  );
});

it('recalls again after the save of the recalling pass was lost', async () => {
  await using t = await createTestServices();
  const { repo, old } = await rebuild(t);
  const { ctx, p } = repo;
  await processProject(ctx, p);
  await repo.serve();
  const before = await readLane(ctx, p);
  await processProject(ctx, p);
  const after = await readLane(ctx, p);
  assert.equal(after.entries[0].repair?.cheap, 'recall');
  await t.services.kv.set(QUEUE_NAMESPACE, before.key, before);
  await processProject(ctx, p);
  await processProject(ctx, p);
  const audit = await t.services.audit.list({ action: 'merge.recall' });
  assert.equal(audit.length, 1);
  const e = await drive(repo, old.id, 'needs decision');
  assert.equal(e.plain, undefined);
  assert.equal(e.repair?.cheap, 'recall');
});

/** Three places that look the same, far enough apart for a hunk each.
 * @param {string[]} lines - What each of them holds
 * @returns {Record<string,string>} The file */
const places = lines => ({
  'same.mjs': lines
    .map((line, i) => `part ${i}\na\nb\nc\n${line}\nd\ne\nf\n`)
    .join(''),
});

/** The work changes all three places, the target the first two.
 * @param {Lab} repo - Checkout
 * @returns {Promise<string>} Queued work */
async function equalHunks({ commit, work, publish, submit, review }) {
  const start = await commit('start', places(['old', 'old', 'old']));
  await publish('HEAD');
  await commit('work', places(['work', 'work', 'work']));
  const item = await submit(start);
  await review(item);
  await work('switch', '-qC', 'target', start);
  await commit('target', places(['target', 'target', 'old']));
  await publish('HEAD');
  return item.id;
}

for (const [what, lines] of /** @type {const} */ ([
  ['resolved the first', ['work', 'target', 'old']],
  ['resolved the first and added a third', ['work', 'target', 'target']],
])) {
  it(`asks a writer when the target ${what} of two equal hunks`, async () => {
    await using t = await createTestServices();
    const { repo, old, waiting } = await rebuild(t, 'approved', {
      start: equalHunks,
      moved: places([...lines]),
    });
    const [first, second] = waiting.accepted?.pairs ?? [];
    assert.equal(first.key, second.key);
    assert.notEqual(first.answer, second.answer);
    const e = await drive(repo, old.id, 'writer');
    assert.equal(
      e.repair?.pending?.length,
      lines.filter(line => line === 'target').length
    );
    const audit = await t.services.audit.list({ action: 'merge.recall' });
    assert.equal(audit.length, 0);
  });
}

it('asks a writer when two models gave equal hunks the same answer', async () => {
  await using t = await createTestServices();
  const { repo, old } = await rebuild(t, 'approved', {
    start: equalHunks,
    moved: places(['work', 'target', 'old']),
  });
  const { ctx, p } = repo;
  const lane = await readLane(ctx, p);
  const pairs = lane.entries.find(e => e.id === old.id)?.accepted?.pairs ?? [];
  const [first, second] = pairs;
  second.answer = first.answer;
  second.writer = { ...first.writer, target: 'claude:other' };
  await t.services.kv.set(QUEUE_NAMESPACE, lane.key, lane);
  const e = await drive(repo, old.id, 'writer');
  assert.equal(e.repair?.pending?.length, 1);
});

for (const by of [MERGE_QUEUE_ACTOR.by, 'person:operator']) {
  it(`${by === MERGE_QUEUE_ACTOR.by ? 'falls back once' : 'stops for a person'} after ${by} cancels the review`, async () => {
    await using t = await createTestServices();
    const { repo, old } = await rebuild(t, 'approved', {
      policy: { parkStoppedConflicts: true },
    });
    const { ctx, p, queue } = repo;
    let e;
    for (let i = 0; i < 8 && e?.repair?.stage !== 'reviewing'; i++) {
      await repo.serve();
      await processProject(ctx, p);
      const entries = await entriesOf(repo);
      e = entries.get(old.id);
    }
    assert.equal(e?.repair?.cheap, 'recall');
    if (by === MERGE_QUEUE_ACTOR.by) {
      t.clock.advance(16 * MINUTE_MS);
    } else {
      await queue.cancel(String(e.repair.active), { by });
    }
    await processProject(ctx, p);
    await processProject(ctx, p);
    const entries = await entriesOf(repo);
    const stopped = entries.get(old.id);
    if (by !== MERGE_QUEUE_ACTOR.by) {
      assert.equal(stopped?.state, 'failed');
      assert.match(String(stopped.reason), /review cancelled/);
      return;
    }
    assert.notEqual(stopped?.state, 'failed', stopped?.reason);
    assert.equal(stopped?.plain, stopped?.head);
    assert.equal(stopped?.accepted, undefined);
    await drive(repo, old.id, 'writer');
    const audit = await t.services.audit.list({ action: 'merge.recall' });
    assert.equal(audit.length, 2);
  });
}

/** Let the host report checks, which the real reader judges.
 * @param {Lab} repo - Queue
 * @param {(sha:string,name:string)=>string|null|undefined} conclude - Result on a commit, undefined while nothing is reported
 * @param {{names?:string[],required?:string[]}} [checks] - What the host runs, and which of it the branch requires */
function hostCheck(
  { ctx },
  conclude,
  { names = ['test'], required = names } = {}
) {
  ctx.requiredChecks = async (_, __, base) => (sha, named, selected, options) =>
    requiredContexts(
      async path => {
        if (path.startsWith('branches/')) {
          return {
            checks: required.map(context => ({ context, app_id: null })),
          };
        }
        if (path.startsWith('rules/')) {
          return [];
        }
        const runs = names.map(name => ({
          name,
          app: { id: 1 },
          conclusion: conclude(path.split('/')[1], name),
        }));
        const check_runs = path.includes('/check-runs')
          ? runs.filter(run => run.conclusion !== undefined)
          : [];
        return { check_runs, statuses: [] };
      },
      base,
      sha,
      { named: named === true, selected, ...options }
    );
}

/** Pass until nothing changes any more.
 * @param {Lab} repo - Queue
 * @param {string} id - Entry
 * @returns {Promise<Entry>} Where it ended */
async function settled(repo, id) {
  let e;
  for (let i = 0; i < 16; i++) {
    await processProject(repo.ctx, repo.p);
    const entries = await entriesOf(repo);
    e = entries.get(id);
    assert.ok(e);
    await repo.serve(replies(e));
  }
  return /** @type {Entry} */ (e);
}

/** @param {Entry} e - Queue entry
 * @returns {number} How often it was rebuilt without saved answers */
const plainRebuilds = ({ history }) =>
  history?.filter(line => line.startsWith('Rebuilding without')).length ?? 0;

for (const [what, mode, policy] of /** @type {const} */ ([
  ['every entry waits for', 'approved', { waitForRequiredCI: true }],
  ['the project selects', 'approved', { requiredChecks: ['test'] }],
  ['a standing approval needs', 'standing', {}],
])) {
  it(`falls back once when a host check fails that ${what}`, async () => {
    await using t = await createTestServices();
    const { repo, old } = await rebuild(t, mode, {
      policy: { ...policy, parkStoppedConflicts: true },
    });
    const base = await repo.run('rev-parse', 'main');
    hostCheck(repo, sha => (sha === base ? 'success' : 'failure'));
    const e = await drive(repo, old.id, 'waiting');
    assert.equal(e.plain, e.head);
    assert.equal(e.accepted, undefined);
    assert.equal(e.approvals, undefined);
    assert.equal(e.reason, undefined);
    assert.match(String(e.history?.at(-1)), /Required CI failed: test/);
    await drive(repo, old.id, 'writer');
    const last = await settled(repo, old.id);
    assert.equal(last.repair?.cheap, undefined);
    assert.ok(last.repair?.attempts.length);
    assert.equal(plainRebuilds(last), 1);
    const audit = await t.services.audit.list({ action: 'merge.recall' });
    assert.equal(audit.length, 2);
    const tip = await repo.run('rev-parse', 'main');
    assert.equal(tip, base);
  });
}

for (const [what, target, candidate] of /** @type {const} */ ([
  ['is still running', 'success', null],
  ['fails on the target too', 'failure', 'failure'],
])) {
  it(`keeps recalled work while a selected check ${what}`, async () => {
    await using t = await createTestServices();
    const { repo, old } = await rebuild(t, 'approved', {
      policy: { requiredChecks: ['test'] },
    });
    const base = await repo.run('rev-parse', 'main');
    hostCheck(repo, sha => (sha === base ? target : candidate));
    const e = await settled(repo, old.id);
    assert.equal(e.state, 'needs decision');
    assert.equal(e.repair?.cheap, 'recall');
    assert.equal(plainRebuilds(e), 0);
  });
}

it('falls back when a required host check fails right before the push', async () => {
  await using t = await createTestServices();
  const { repo, old } = await rebuild(t, 'approved', {
    policy: { waitForRequiredCI: true },
  });
  const {
    id,
    base: expected,
    candidate,
  } = await drive(repo, old.id, 'needs decision');
  await control(
    repo.ctx,
    { action: 'approve', id, expected, candidate },
    'person:operator',
    true
  );
  await drive(repo, id, 'landing');
  hostCheck(repo, sha => (sha === expected ? 'success' : 'failure'));
  await processProject(repo.ctx, repo.p);
  const entries = await entriesOf(repo);
  const e = entries.get(id);
  assert.equal(e?.state, 'waiting', e?.reason);
  assert.equal(e.plain, e.head);
  assert.equal(e.approvals, undefined);
  assert.equal(e.inFlight, undefined);
  assert.equal(e.actor, undefined);
  const tip = await repo.run('rev-parse', 'main');
  assert.equal(tip, expected);
});

for (const [what, policy] of /** @type {const} */ ([
  ['the branch requires', { waitForRequiredCI: true }],
  ['the project selects', { requiredChecks: ['commitlint'] }],
])) {
  it(`stops for a person when only a message check fails that ${what}`, async () => {
    await using t = await createTestServices();
    const { repo, old } = await rebuild(t, 'approved', {
      policy: { ...policy, parkStoppedConflicts: true },
    });
    const base = await repo.run('rev-parse', 'main');
    hostCheck(
      repo,
      (sha, name) => (sha === base || name === 'test' ? 'success' : 'failure'),
      { names: ['commitlint', 'test'] }
    );
    const e = await settled(repo, old.id);
    assert.equal(plainRebuilds(e), 0);
    assert.equal(e.state, 'failed');
    assert.match(String(e.reason), /Commit message checks still fail/);
  });
}

it('falls back once when a message check fails with another one', async () => {
  await using t = await createTestServices();
  const { repo, old } = await rebuild(t, 'approved', {
    policy: { waitForRequiredCI: true },
  });
  const base = await repo.run('rev-parse', 'main');
  hostCheck(repo, sha => (sha === base ? 'success' : 'failure'), {
    names: ['commitlint', 'test'],
  });
  const e = await drive(repo, old.id, 'waiting');
  assert.equal(e.plain, e.head);
});

it('falls back on a selected check where the branch requires none', async () => {
  await using t = await createTestServices();
  const { repo, old } = await rebuild(t, 'approved', {
    policy: { waitForRequiredCI: true, requiredChecks: ['test'] },
  });
  const base = await repo.run('rev-parse', 'main');
  hostCheck(repo, sha => (sha === base ? 'success' : 'failure'), {
    required: [],
  });
  const e = await drive(repo, old.id, 'waiting');
  assert.equal(e.plain, e.head);
});

it('starts over without the wait for a check that reported late', async () => {
  await using t = await createTestServices();
  const { repo, old } = await rebuild(t, 'approved', {
    policy: { waitForRequiredCI: true },
  });
  const base = await repo.run('rev-parse', 'main');
  /** @type {Map<string,string>} */
  const late = new Map();
  hostCheck(repo, sha => (sha === base ? 'success' : late.get(sha)));
  const { candidate } = await drive(repo, old.id, 'checking');
  assert.ok(candidate);
  await settled(repo, old.id);
  t.clock.advance(6 * MINUTE_MS);
  await processProject(repo.ctx, repo.p);
  const before = await entriesOf(repo);
  assert.ok(before.get(old.id)?.checksWait?.missingAt);
  late.set(candidate, 'failure');
  t.clock.advance(2 * MINUTE_MS);
  const e = await drive(repo, old.id, 'waiting');
  assert.equal(e.plain, e.head);
  assert.equal(e.checksWait, undefined);
  const view = await shown(repo, e.id);
  assert.doesNotMatch(view.status, /Blocked/);
});
