/** @import { Project, QueueService, JobsService } from '#services/types.d.ts' */
/** @import { ModuleContext } from '../../../types.d.ts' */
/** @import { Entry } from '../types.d.ts' */
/** @import { QueueHooks } from './types.d.ts' */

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { lanes } from '../merge.mjs';
import { processProject } from '../processor.mjs';
import {
  entriesOf,
  filesAt,
  lab,
  settle,
  shown,
  started,
  submitAll,
} from './queue-lab.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import {Lab} from './queue-lab.mjs' */
/** @import {FailureKind,Job} from '#services/types.d.ts' */

const policy = {
  checks: [['npm', 'test']],
  queueFixOnFailure: true,
  gateRepairAttempts: 2,
};

/** @param {TestServices} t - Scratch home
 * @param {object} [extra] - Queue settings
 * @returns {Promise<{ t: TestServices; p: Project; ctx: ModuleContext; run: (...args: string[]) => Promise<string>; work: (...args: string[]) => Promise<string>; commit: (name: string, files: Record<string, string>) => Promise<string>; submit: (baseCommit: string, parentId?: string) => Promise<{ id: string; head: string; }>; review: ({ id, head }: { id: string; head: string; }, verdict?: string) => Promise<void>; publish: (name: string) => Promise<string>; drain: (id: string, replies?: { answers?: string[][]; verdict?: string; authorize?: () => Promise<void>; }) => Promise<{ entry: Entry; reviews: number; }>; serve: (reply?: (job: Job) => Promise<string | undefined>, hold?: (job: Job) => boolean) => Promise<void>; release: () => Promise<void>; hooks: QueueHooks; queue: QueueService; source: string; root: string; history: () => Promise<string>; jobs: JobsService; }>}
 */
async function named(t, extra) {
  await t.services.nodes.register({
    id: 'node',
    name: 'build-1',
    role: 'satellite',
    address: null,
    version: '0.3.0',
  });
  return lab(t, { ...policy, ...extra });
}

/** @param {Lab} repo - Fixture
 * @param {'integration'|'target'|'change'} part - Which job to pick
 * @returns {Promise<(job:Job)=>boolean>} Whether a job is that one */
async function picks(repo, part) {
  const target = await repo.run('rev-parse', 'main');
  if (part === 'target') {
    // The queue tests the target only for a change that fails.
    repo.hooks.check = async () => `1-${'a'.repeat(64)}`;
  }
  return job =>
    part === 'integration'
      ? Boolean(job.metadata.mergeHead)
      : job.title.startsWith('Check') &&
        (job.baseRef === target) === (part === 'target');
}

const outOfMemory = {
  error: 'ran out of memory',
  memory: { oom: true, peak: 2 ** 31 },
};
const crashed =
  'the agent process died without writing a status (crash, OOM or reboot)';
const died = 'The process of the job on build-1 ended without a result';

for (const [cause, part, end, what, next] of /** @type {const} */ ([
  [
    'whose process died, on the target',
    'target',
    { kind: 'process', error: 'the process of this job ended' },
    died,
    'The node may have restarted or run out of memory. Check it, then retry',
  ],
  [
    'whose process died, on the change',
    'change',
    { kind: 'process', error: 'the process of this job ended' },
    died,
    'The node may have restarted or run out of memory. Check it, then retry',
  ],
  [
    'whose process died while it prepared the commit',
    'integration',
    { kind: 'process', error: 'the process of this job ended' },
    died,
    'The node may have restarted or run out of memory. Check it, then retry',
  ],
  [
    'whose process died on an older node',
    'change',
    { error: `${crashed}: npm warn deprecated` },
    died,
    'The node may have restarted or run out of memory. Check it, then retry',
  ],
  [
    'on a full disk',
    'change',
    { kind: 'disk', error: 'ENOSPC: no space left on device, mkdir' },
    'The disk on build-1 is full',
    'Free up space there, then retry',
  ],
  [
    'on a full disk of an older node',
    'integration',
    { error: 'git commit failed: fatal: No space left on device' },
    'The disk on build-1 is full',
    'Free up space there, then retry',
  ],
  [
    'without a working sandbox',
    'integration',
    { kind: 'sandbox', error: 'Git cannot run in its sandbox: bwrap: no' },
    'Git cannot run in its sandbox on build-1',
    'Follow the alert of that node, then retry',
  ],
  [
    'short of memory',
    'change',
    { kind: 'pressure', error: 'memory pressure persisted for one minute' },
    'The job was stopped because memory on build-1 stayed short',
    'Run fewer jobs there at a time, then retry',
  ],
  [
    'that could not start',
    'target',
    { kind: 'start', error: 'the agent launcher closed the connection.' },
    'The job could not start on build-1: the agent launcher closed the connection',
    'Fix that, then retry',
  ],
  [
    'whose Git command took too long',
    'integration',
    { kind: 'git', error: 'git commit failed: timed out after 60000 ms' },
    'A Git command on build-1 did not finish: git commit failed: timed out after 60000 ms',
    'Check the node, then retry',
  ],
])) {
  it(`tries a job again ${cause}, three times and without a fix`, async () => {
    await using t = await createTestServices();
    const repo = await named(t);
    const { ctx, hooks, p, serve } = repo;
    const ids = await submitAll(repo, ['a']);
    const isPart = await picks(repo, part);
    hooks.end = job => (isPart(job) ? end : undefined);
    const reasons = new Set();
    let e;
    for (let i = 0; i < 24 && e?.state !== 'failed'; i++) {
      await processProject(ctx, p);
      e = await shown(repo, ids.a);
      if (e.state === 'waiting' && e.reason) {
        reasons.add(`${e.tries.used} of ${e.tries.limit}: ${e.reason}`);
      }
      await serve();
      t.clock.advance(60_000);
    }
    assert.equal(e.state, 'failed', e.reason);
    assert.deepEqual(
      [...reasons],
      [`2 of 3: ${what}. Retrying.`, `3 of 3: ${what}. Retrying.`]
    );
    assert.equal(e.reason, `${what}. ${next}`);
    assert.equal(e.needsPerson, true);
    assert.equal(e.fix, undefined);
    assert.equal(e.gate, undefined, 'no repair of the checks either');
    assert.equal(e.work?.note, undefined, 'the reason says it already');
    const titles = await started(repo);
    assert.equal(titles.filter(title => title === 'Integrate').length, 3);
    assert.ok(titles.every(title => !/fix|repair/i.test(title)));
  });
}

it('lands work after its check was lost once', async () => {
  await using t = await createTestServices();
  const repo = await named(t);
  const { hooks, ctx, p, drain, serve } = repo;
  const ids = await submitAll(repo, ['a']);
  const isPart = await picks(repo, 'change');
  let ended = 0;
  hooks.end = job =>
    isPart(job) && !ended++ ? { kind: 'process', error: crashed } : undefined;
  for (let i = 0; i < 3; i++) {
    await processProject(ctx, p);
    await serve();
  }
  await processProject(ctx, p);
  t.clock.advance(60_000);
  const { entry } = await drain(ids.a);
  assert.equal(entry.state, 'landed', entry.reason);
  assert.equal(entry.fix, undefined);
});

it('blames no member of a batch for a lost check', async () => {
  await using t = await createTestServices();
  const repo = await named(t, { batchSize: 3, batchWaitSeconds: 0 });
  const { hooks, ctx, p, serve } = repo;
  const ids = await submitAll(repo, ['a', 'b', 'c']);
  let ended = 0;
  const isPart = await picks(repo, 'change');
  hooks.end = job =>
    isPart(job) && !ended++ ? { kind: 'process', error: crashed } : undefined;
  /** @type {string[]} */
  let states = [];
  for (let i = 0; i < 16; i++) {
    await processProject(ctx, p);
    const [lane] = await lanes(ctx);
    states = Object.values(ids).map(id => {
      const entry = lane.entries.find(e => e.id === id);
      assert.ok(entry, id);
      assert.doesNotMatch(entry.reason ?? '', /Returned from a batch/);
      return entry.state;
    });
    await serve();
    t.clock.advance(60_000);
  }
  assert.deepEqual(states, ['landed', 'landed', 'landed']);
});

for (const [cause, end] of /** @type {const} */ ([
  ['is killed by its own time limit', { error: 'killed by SIGKILL' }],
  ['runs out of memory', outOfMemory],
  [
    'starts too many processes',
    { kind: 'tasks', error: 'ran out of tasks (limit 512)' },
  ],
])) {
  it(`blames only the member of a batch that ${cause}`, async () => {
    await using t = await createTestServices();
    const repo = await named(t, { batchSize: 3, batchWaitSeconds: 0 });
    const { hooks } = repo;
    const ids = await submitAll(repo, ['a', 'b', 'c']);
    const isPart = await picks(repo, 'change');
    hooks.end = async job => {
      if (!isPart(job)) {
        return;
      }
      const files = await filesAt(repo, String(job.baseRef));
      return files.includes('b') ? end : undefined;
    };
    await settle(repo);
    const lane = await entriesOf(repo);
    const [a, b, c] = ['a', 'b', 'c'].map(name => lane.get(ids[name]));
    for (const e of [a, c]) {
      assert.equal(e?.state, 'landed', e?.reason);
      assert.doesNotMatch(String(e.history), /Returned from a batch/);
    }
    assert.equal(b?.state, 'failed', b?.reason);
    assert.equal(b.needsPerson, undefined);
    assert.ok(b.fix);
  });
}

for (const [cause, part, end, reason] of /** @type {const} */ ([
  [
    'cannot run on the node at all',
    'change',
    { kind: 'refused', error: 'project folder /srv/x is missing' },
    'The job cannot run on build-1: project folder /srv/x is missing. Fix that, then retry',
  ],
  [
    'takes too long on the target',
    'target',
    { kind: 'timeout', error: 'timed out after 240 min' },
    'The checks of the target took longer than a job may run. Raise the time limit per job, then retry',
  ],
  [
    'cannot set up the target',
    'target',
    { kind: 'setup', error: 'setup command failed (1): npm error lockfile' },
    'Jobs cannot start on the target: setup command failed (1): npm error lockfile. Fix it there, then retry',
  ],
  [
    'cannot set up the target for an integration on an older node',
    'integration',
    { error: 'setup command failed (1)' },
    'Jobs cannot start on the target: setup command failed (1). Fix it there, then retry',
  ],
  [
    'starts too many processes on the target',
    'target',
    { kind: 'tasks', error: 'ran out of tasks (limit 512)' },
    'The checks of the target started more processes on build-1 than a job may have. Raise that limit, then retry',
  ],
  [
    'ends in another way on the target',
    'target',
    { error: 'killed by SIGSEGV' },
    'The checks of the target did not finish: killed by SIGSEGV. Fix that, then retry',
  ],
])) {
  it(`asks a person at once if a job ${cause}`, async () => {
    await using t = await createTestServices();
    const repo = await named(t);
    const { hooks, drain } = repo;
    const ids = await submitAll(repo, ['a']);
    const isPart = await picks(repo, part);
    hooks.end = job => (isPart(job) ? end : undefined);
    await drain(ids.a);
    const e = await shown(repo, ids.a);
    assert.equal(e.reason, reason);
    assert.equal(e.needsPerson, true);
    assert.equal(e.fix, undefined);
    const titles = await started(repo);
    assert.equal(titles.filter(title => title === 'Integrate').length, 1);
  });
}

for (const [part, reason, blamed] of /** @type {const} */ ([
  [
    'target',
    'The checks of the target ran out of memory on build-1. Give jobs more memory there, then retry',
    false,
  ],
  [
    'change',
    'The checks of this change ran out of memory, unlike those of the target',
    true,
  ],
])) {
  it(`gives checks of the ${part} one more try with more memory`, async () => {
    await using t = await createTestServices();
    const repo = await named(t);
    const { hooks, drain } = repo;
    const ids = await submitAll(repo, ['a']);
    const isPart = await picks(repo, part);
    let ended = 0;
    hooks.end = job => {
      ended += Number(isPart(job));
      return isPart(job) ? outOfMemory : undefined;
    };
    await drain(ids.a);
    const e = await shown(repo, ids.a);
    assert.equal(ended, 2);
    assert.equal(e.reason, reason);
    assert.equal(e.needsPerson, blamed ? undefined : true);
    assert.equal(Boolean(e.fix), blamed);
  });
}

for (const [change, reason] of /** @type {const} */ ([
  ['cancel', 'Somebody cancelled the job. Retry to start it again'],
  ['park', 'Somebody put the job on hold. Retry to start another one'],
])) {
  it(`starts no fix after somebody chose to ${change} a check`, async () => {
    await using t = await createTestServices();
    const repo = await named(t);
    const { ctx, p, queue, serve } = repo;
    const ids = await submitAll(repo, ['a']);
    await processProject(ctx, p);
    await serve();
    await processProject(ctx, p);
    const { checks } = await shown(repo, ids.a);
    await queue[change](checks.at(-1), { by: 'person:p_1' });
    await serve();
    await processProject(ctx, p);
    const e = await shown(repo, ids.a);
    assert.equal(e.reason, reason);
    assert.equal(e.needsPerson, true);
    assert.equal(e.fix, undefined);
  });
}

for (const [cause, end, reason] of /** @type {const} */ ([
  [
    'does not set up',
    { kind: 'setup', error: 'setup command failed (1): npm error lockfile' },
    /^setup command failed \(1\)/,
  ],
  [
    'takes too long',
    { kind: 'timeout', error: 'timed out after 240 min' },
    /^The checks of this change took longer than a job may run, unlike those of the target$/,
  ],
  [
    'starts too many processes',
    { kind: 'tasks', error: 'ran out of tasks (limit 512)' },
    /^The checks of this change started more processes than a job may have, unlike those of the target$/,
  ],
  [
    'needs more file watchers than the node allows',
    {
      error:
        "setup command failed (1): Error: ENOSPC: System limit for number of file watchers reached, watch '/x'\n  code: 'ENOSPC',",
    },
    /^setup command failed \(1\): Error: ENOSPC: System limit for number of file watchers/,
  ],
  ['crashes its checks', { error: 'killed by SIGSEGV' }, /^killed by SIGSEGV$/],
  [
    'hangs until its own time limit kills it',
    { error: 'killed by SIGKILL' },
    /^killed by SIGKILL$/,
  ],
  // As of `trap 'kill 0' EXIT` in a test script.
  [
    'ends its own checks with SIGTERM',
    { error: 'killed by SIGTERM: failing test' },
    /^killed by SIGTERM: failing test$/,
  ],
])) {
  it(`still blames a change that ${cause}`, async () => {
    await using t = await createTestServices();
    const repo = await named(t);
    const { hooks, drain } = repo;
    const ids = await submitAll(repo, ['a']);
    const isPart = await picks(repo, 'change');
    hooks.end = job => (isPart(job) ? end : undefined);
    await drain(ids.a);
    const e = await shown(repo, ids.a);
    assert.match(e.reason, reason);
    assert.equal(e.needsPerson, undefined);
    assert.ok(e.fix);
  });
}

it('says why a fix waits for another try, and on which node it ended', async () => {
  await using t = await createTestServices();
  const repo = await named(t, { gateRepairAttempts: 0 });
  const { hooks, drain, queue } = repo;
  hooks.check = async ref => {
    const files = await repo.run('ls-tree', '--name-only', ref);
    return files.split('\n').includes('a') ? `1-${'a'.repeat(64)}` : 'ok';
  };
  const ids = await submitAll(repo, ['a']);
  await drain(ids.a);
  const notes = [];
  for (let state = 'queued'; state === 'queued'; t.clock.advance(3_600_000)) {
    const job = await queue.lease({ nodeId: 'node' });
    assert.ok(job);
    ({ state } = await queue.fail(job.id, job.leaseToken, {
      kind: 'process',
      error: 'the process of this job ended',
    }));
    const { work } = await shown(repo, ids.a);
    notes.push(work.note);
  }
  assert.deepEqual(notes, [
    'The process of the job ended without a result. Retrying.',
    'The process of the job ended without a result. Retrying.',
    `${died}. Open it and run it again.`,
  ]);
});
