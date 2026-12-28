/** @import { Project, Job } from '#services/models.d.ts' */
/** @import { ModuleContext } from '../../../types.d.ts' */
/** @import { Entry as EntryType } from '../types.d.ts' */
/** @import { QueueHooks } from './types.d.ts' */
/** @import { QueueService, JobsService } from '#services/types.d.ts' */

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { compactTests } from '#executor/check-report.mjs';
import { addOwner, createTestServices } from '#test/services.mjs';

import { control } from '../control.mjs';
import { readLane, saveLane } from '../state.mjs';
import {
  entriesOf,
  filesAt,
  lab,
  settle,
  subjects,
  submitAll,
} from './queue-lab.mjs';

/** @import {TestServices} from '#test/types.d.ts' */
/** @import {Entry} from '../merge.mjs' */
/** @import {Lab} from './queue-lab.mjs' */

const checks = [['npm', 'test']];
const red = `1-${'b'.repeat(64)}`;
const other = `1-${'c'.repeat(64)}`;

/** A queue whose checks fail on commits that hold certain files.
 * @param {TestServices} t - Scratch home
 * @param {object} [policy] - Queue settings
 * @param {Record<string,string>} [failures] - Result by file
 * @returns {Promise<{ repo: { t: TestServices; p: Project; ctx: ModuleContext; run: (...args: string[]) => Promise<string>; work: (...args: string[]) => Promise<string>; commit: (name: string, files: Record<string, string>) => Promise<string>; submit: (baseCommit: string, parentId?: string) => Promise<{ id: string; head: string; }>; review: ({ id, head }: { id: string; head: string; }, verdict?: string) => Promise<void>; publish: (name: string) => Promise<string>; drain: (id: string, replies?: { answers?: string[][]; verdict?: string; authorize?: () => Promise<void>; }) => Promise<{ entry: EntryType; reviews: number; }>; serve: (reply?: (job: Job) => Promise<string | undefined>, hold?: (job: Job) => boolean) => Promise<void>; release: () => Promise<void>; hooks: QueueHooks; queue: QueueService; source: string; root: string; history: () => Promise<string>; jobs: JobsService; }; tested: string[]; }>}
 */
async function scripted(t, policy = {}, failures = {}) {
  const repo = await lab(t, { checks, ...policy });
  /** @type {string[]} */
  const tested = [];
  repo.hooks.check = async ref => {
    tested.push(ref);
    const files = await filesAt(repo, ref);
    const bad = Object.keys(failures).findLast(name => files.includes(name));
    return bad ? failures[bad] : 'ok';
  };
  return { repo, tested };
}

/** @param {Lab} repo - Fixture
 * @param {string} name - New file, on top of the target
 * @returns {Promise<string>} Approved work that waits in the queue */
async function addWork(repo, name) {
  const { work, commit, submit, review, run } = repo;
  const start = await run('rev-parse', 'main');
  await work('fetch', '-q', 'origin');
  await work('switch', '-qC', name, start);
  await commit('start', { start: name });
  await commit(name, { [name]: `${name}\n` });
  const item = await submit(start);
  await review(item);
  return item.id;
}

for (const batchSize of [1, 3]) {
  it(`tests only the commit that lands if it passes, ${batchSize} at a time`, async () => {
    await using t = await createTestServices();
    const policy = { batchSize, batchWaitSeconds: 0 };
    const { repo, tested } = await scripted(t, policy);
    const names = ['a', 'b', 'c'].slice(0, batchSize);
    const ids = await submitAll(repo, names);
    await settle(repo);
    const tip = await repo.run('rev-parse', 'main');
    assert.deepEqual(tested, [tip]);
    const entries = await entriesOf(repo);
    const audits = await t.services.audit.list({ action: 'merge.landed' });
    assert.equal(audits.length, names.length);
    for (const id of Object.values(ids)) {
      const e = entries.get(id);
      assert.equal(e?.state, 'landed', e?.reason);
      assert.deepEqual(e.results, ['ok']);
      assert.equal(e.baseline, undefined, 'nobody knows the target');
    }
    assert.ok(audits.every(({ data }) => data.baseline === undefined));
  });
}

for (const [name, policy, failures, state, reason] of /** @type {const} */ ([
  ['a new failure', {}, { a: red }, 'failed', /^New failures in checks 1$/],
  ['an inherited failure', {}, { target: red }, 'landed', undefined],
  [
    'an inherited failure that the queue does not allow',
    { allowBaselineFailures: false },
    { target: red },
    'failed',
    /^The target itself fails checks 1/,
  ],
  [
    'another failure than that of the target',
    {},
    { target: red, a: other },
    'failed',
    /^New failures in checks 1$/,
  ],
])) {
  it(`tests the target after the change to judge ${name}`, async () => {
    await using t = await createTestServices();
    const { repo, tested } = await scripted(t, policy, failures);
    const ids = await submitAll(repo, ['a']);
    const target = await repo.run('rev-parse', 'main');
    const { entry } = await repo.drain(ids.a);
    assert.equal(entry.state, state, entry.reason);
    if (reason) {
      assert.match(String(entry.reason), reason);
    }
    assert.deepEqual(tested, [entry.candidate, target]);
    assert.equal(entry.baseline?.length, 1);
  });
}

it('tests the target of a batch once while it looks for the bad member', async () => {
  await using t = await createTestServices();
  const policy = { batchSize: 4, batchWaitSeconds: 0 };
  const { repo, tested } = await scripted(t, policy, { b: red });
  const ids = await submitAll(repo, ['a', 'b', 'c', 'd']);
  const target = await repo.run('rev-parse', 'main');
  await settle(repo);
  const entries = await entriesOf(repo);
  assert.deepEqual(
    Object.values(ids).map(id => entries.get(id)?.state),
    ['landed', 'failed', 'landed', 'landed']
  );
  assert.notEqual(tested[0], target);
  assert.equal(tested.filter(ref => ref === target).length, 1);
  // The others landed. Then `b` failed alone on them.
  const tip = await repo.run('rev-parse', 'main');
  const again = tested.filter((ref, i) => tested.indexOf(ref) !== i);
  assert.deepEqual(again, [tip]);
});

it('blames no change for a time limit that the target exceeds too', async () => {
  await using t = await createTestServices();
  const { repo } = await scripted(t);
  const ids = await submitAll(repo, ['a']);
  repo.hooks.end = job =>
    job.title.startsWith('Check')
      ? { kind: 'timeout', error: 'timed out after 240 min' }
      : undefined;
  const { entry } = await repo.drain(ids.a);
  assert.equal(entry.checks?.length, 2);
  assert.match(
    String(entry.reason),
    /^The checks of the target took longer than a job may run/
  );
});

it('still pauses on a red target when the change would pass', async () => {
  await using t = await createTestServices();
  const { repo, tested } = await scripted(t, { pauseOnRedBase: true });
  const ids = await submitAll(repo, ['a']);
  const target = await repo.run('rev-parse', 'main');
  repo.hooks.check = async ref => {
    tested.push(ref);
    return ref === target ? red : 'ok';
  };
  await settle(repo);
  const lane = await readLane(repo.ctx, repo.p);
  assert.equal(lane.paused, true);
  const entries = await entriesOf(repo);
  assert.equal(entries.get(ids.a)?.reason, 'Base checks failed');
  assert.equal(tested[0], target);
  const tip = await repo.run('rev-parse', 'main');
  assert.equal(tip, target);
});

it('never lands on an unknown target if a red one pauses the queue', async () => {
  await using t = await createTestServices();
  const { repo, tested } = await scripted(t, {
    pauseOnRedBase: true,
    approvalMode: 'per-entry',
  });
  const { ctx, p } = repo;
  const ids = await submitAll(repo, ['a']);
  await settle(repo, async () => {
    const entries = await entriesOf(repo);
    return entries.get(ids.a)?.state === 'needs decision';
  });
  const old = await readLane(ctx, p);
  const lane = structuredClone(old);
  const [e] = lane.entries;
  e.checks = e.checks?.slice(-1);
  await saveLane(ctx, old, lane);
  const { candidate, base: expected } = e;
  await addOwner(t, 'owner');
  await control(
    ctx,
    { action: 'approve', id: e.id, candidate, expected },
    'person:owner',
    true
  );
  await settle(repo);
  assert.equal(tested.length, 2);
  const log = await subjects(repo);
  assert.equal(log.at(-1), 'target');
});

for (const [policy, state, paused] of /** @type {const} */ ([
  [{ pauseOnRedBase: true }, 'failed', true],
  [{}, 'landed', false],
])) {
  it(`never takes the report of a change for the target, ${state} after a check that picked its tests`, async () => {
    await using t = await createTestServices();
    const { repo } = await scripted(t, policy);
    /** @type {string[]} */
    const tested = [];
    // Without a change it runs every test, and only then finds what `a` broke.
    repo.hooks.check = async ref => {
      const tip = await repo.run('rev-parse', 'main');
      const files = await filesAt(repo, ref);
      tested.push(ref === tip ? 'target' : 'change');
      const seen = ref === tip || files.includes('b');
      return seen && files.includes('a') ? red : 'ok';
    };
    const a = await addWork(repo, 'a');
    await repo.drain(a);
    tested.length = 0;
    const b = await addWork(repo, 'b');
    await settle(repo);
    const lane = await readLane(repo.ctx, repo.p);
    assert.equal(Boolean(lane.paused), paused);
    const entry = lane.entries.find(e => e.id === b);
    assert.equal(entry?.state, state, entry?.reason);
    assert.deepEqual(entry?.baseline, [red]);
    assert.deepEqual(tested.toSorted(), ['change', 'target']);
  });
}

for (const [policy, reason] of /** @type {const} */ ([
  [{ allowBaselineFailures: false }, /^The target itself fails checks 1/],
  [{ pauseOnRedBase: true }, /^Base checks failed$/],
])) {
  it(`blames no change for a service that broke, with ${Object.keys(policy)}`, async () => {
    await using t = await createTestServices();
    const { repo } = await scripted(t, { ...policy, gateRepairAttempts: 1 });
    const a = await addWork(repo, 'a');
    await repo.drain(a);
    repo.hooks.check = async () => red;
    repo.hooks.repair = async () => assert.fail('nothing to repair');
    const b = await addWork(repo, 'b');
    await settle(repo);
    const entries = await entriesOf(repo);
    assert.match(String(entries.get(b)?.reason), reason);
    assert.deepEqual(entries.get(b)?.baseline, [red]);
  });
}

it('requires a person for inherited reader failures and files each item once', async () => {
  await using t = await createTestServices();
  const { repo } = await scripted(t, {
    checkReaders: [{ command: checks[0], reader: 'junit' }],
  });
  const ids = await submitAll(repo, ['a']);
  repo.hooks.check = async ref => {
    repo.hooks.checkRuns = [
      {
        command: 'npm test',
        index: 0,
        code: 1,
        reason: 'exit',
        durationMs: 42,
        tests: [
          {
            id: 'a'.repeat(64),
            file: 'test.js',
            name: 'old',
            message: 'b'.repeat(64),
            status: 'failed',
          },
        ],
      },
    ];
    return ref === target ? red : other;
  };
  const target = await repo.run('rev-parse', 'main');
  await settle(repo, async () => {
    const entries = await entriesOf(repo);
    return entries.get(ids.a)?.state === 'needs decision';
  });
  const page = await t.services.followups.list(
    { projects: null, private: true },
    { for: 'checks', limit: 10 }
  );
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].jobId, null);
  assert.match(page.items[0].finding.suggestion, new RegExp(target));
  const lane = await readLane(repo.ctx, repo.p);
  const [entry] = lane.entries;
  await control(
    repo.ctx,
    {
      action: 'approve',
      id: entry.id,
      candidate: entry.candidate,
      expected: target,
    },
    'person:operator',
    true
  );
  await settle(repo);
  const entries = await entriesOf(repo);
  assert.equal(entries.get(ids.a)?.state, 'landed');
  assert.equal(
    t.eventsOf('alert').filter(e => e.data.kind === 'check.known').length,
    1
  );
});

/** @param {number} count - Tests
 * @param {boolean} [failing] - Whether they fail
 * @returns {object} What a node reports for one command */
const redRun = (count, failing = true) => ({
  command: 'npm test',
  index: 0,
  code: Number(failing),
  reason: 'exit',
  durationMs: 1,
  tests: Array.from({ length: count }, (_, i) => ({
    id: i.toString(16).padStart(64, 'a'),
    file: 'test.js',
    name: `old ${i}`,
    message: 'b'.repeat(64),
    status: failing ? 'failed' : 'passed',
  })),
});

for (const [why, runs] of /** @type {const} */ ([
  ['a node reports no tests', () => undefined],
  [
    'the report of the target disagrees with its result',
    (/** @type {boolean} */ target) => [redRun(1, target)],
  ],
  [
    'the target has no readable report',
    () => [{ ...redRun(1), tests: undefined }],
  ],
  [
    'the report of the change is too big to keep',
    (/** @type {boolean} */ target) => [
      target ? redRun(1) : { ...redRun(1), tests: undefined, oversize: true },
    ],
  ],
])) {
  it(`decides as before when ${why}`, async () => {
    await using t = await createTestServices();
    const { repo } = await scripted(t, {
      checkReaders: [{ command: checks[0], reader: 'junit' }],
    });
    const ids = await submitAll(repo, ['a']);
    const target = await repo.run('rev-parse', 'main');
    let targets = 0;
    repo.hooks.check = async ref => {
      targets += Number(ref === target);
      repo.hooks.checkRuns = /** @type {object[]|undefined} */ (
        runs(ref === target)
      );
      return 'ok';
    };
    await settle(repo);
    const entries = await entriesOf(repo);
    const entry = entries.get(ids.a);
    assert.equal(entry?.state, 'landed', entry?.reason);
    assert.equal(targets, 1);
  });
}

it('tells the owner of many new known failures once, not one by one', async () => {
  await using t = await createTestServices();
  const { repo } = await scripted(t, {
    checkReaders: [{ command: checks[0], reader: 'junit' }],
  });
  repo.hooks.check = async () => {
    repo.hooks.checkRuns = [redRun(25)];
    return red;
  };
  const ids = await submitAll(repo, ['a']);
  await settle(repo, async () => {
    const entries = await entriesOf(repo);
    return entries.get(ids.a)?.state === 'needs decision';
  });
  const page = await t.services.followups.list(
    { projects: null, private: true },
    { for: 'checks', limit: 100 }
  );
  assert.equal(page.items.length, 25);
  const alerts = t.eventsOf('alert').filter(e => e.data.kind === 'check.known');
  assert.equal(alerts.length, 11);
  assert.match(String(alerts.at(-1)?.data.text), /^15 more/);
});

it('lands a change that passes when the checks of the target are lost', async () => {
  await using t = await createTestServices();
  const { repo } = await scripted(t, {
    checkReaders: [{ command: checks[0], reader: 'junit' }],
  });
  const ids = await submitAll(repo, ['a']);
  const target = await repo.run('rev-parse', 'main');
  let lost = 0;
  // No result means that the check job failed.
  repo.hooks.check = async ref => {
    lost += Number(ref === target);
    return /** @type {string} */ (ref === target ? undefined : 'ok');
  };
  await settle(repo);
  const entries = await entriesOf(repo);
  const entry = entries.get(ids.a);
  assert.equal(entry?.state, 'landed', entry?.reason);
  assert.equal(lost, 1);
});

it('stops a green candidate that lost a passing test from a compact target on an older worker', async () => {
  await using t = await createTestServices();
  const { repo } = await scripted(t, {
    checkReaders: [{ command: checks[0], reader: 'junit' }],
  });
  const ids = await submitAll(repo, ['a']);
  const target = await repo.run('rev-parse', 'main');
  const tests = ['a', 'b'].map(name => ({
    id: name.repeat(64),
    file: 'test.js',
    name,
    status: /** @type {const} */ ('passed'),
  }));
  const compact = compactTests(tests);
  assert.ok(compact);
  repo.hooks.check = async ref => {
    const report = ref === target ? { compact } : { tests: tests.slice(1) };
    repo.hooks.checkRuns = [
      {
        command: 'npm test',
        index: 0,
        code: 0,
        reason: 'exit',
        durationMs: 1,
        ...report,
      },
    ];
    return 'ok';
  };
  await settle(repo);
  const entries = await entriesOf(repo);
  assert.match(String(entries.get(ids.a)?.reason), /incomplete test report/);
});
