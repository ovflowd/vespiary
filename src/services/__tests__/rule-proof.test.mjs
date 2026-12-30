import assert from 'node:assert/strict';
import { it } from 'node:test';

import { DAY_MS } from '#core/constants.mjs';
import { bindChecks, plan } from '#executor/check-selection.mjs';
import { createProject, createTestServices } from '#test/services.mjs';

import { runAgain } from '../queue/rerun.mjs';

/** @import { ProofResult } from '#executor/rule-proof.mjs' */
/** @import { Services } from '../types.d.ts' */

const checks = [
  { name: 'lint', command: ['lint'] },
  { name: 'unit', command: ['test'] },
];
const rule = {
  kind: 'code',
  match: ['src/**'],
  selects: ['lint'],
  why: 'code only',
  by: 'person:a',
};
const base = 'a'.repeat(40);
const files = ['src/a.mjs', 'docs/a.md'];
const draft = { status: 'draft', jobs: 0, failures: 0, probes: 0, misses: [] };

/** @param {Services} services - Disposable store
 * @param {Partial<typeof rule>} [change] - Differences from the rule
 * @returns {Promise<{id:string,digest:string,shadow:Awaited<ReturnType<typeof plan>>}>} A project with an observed rule */
async function observed({ projects, kv }, change = {}) {
  const project = await createProject(/** @type {any} */ ({ projects }));
  await projects.update(project.id, {
    providerOverrides: {
      checkSelection: { checks },
      mergeQueue: { checks: checks.map(c => c.command) },
    },
  });
  const current = await projects.get(project.id);
  const shadow = await plan({
    checks: bindChecks(checks, [], current),
    rules: [{ ...rule, ...change }],
    base,
    target: base,
    paths: [change.match ? 'docs/a.md' : 'src/a.mjs'],
    landed: files,
    files,
    special: false,
  });
  await kv.set('check.catalog', project.id, shadow.rules);
  const { digest } = shadow.rules[0];
  return { id: project.id, digest, shadow };
}

/** Queue a proof as the merge queue does and lease it.
 * @param {Services} services - Disposable store
 * @param {string} id - Project
 * @param {string} digest - Rule
 * @returns {Promise<(result:unknown,more?:object)=>Promise<any>>} Ends the job */
async function proving({ projects, queue }, id, digest) {
  await projects.probeCheck(id, digest, {
    confirm: async () => {},
    enqueue: async (project, { ruleProof }) => {
      const job = await queue.enqueue(
        {
          project: project.id,
          title: 'Prove',
          prompt: 'x',
          mode: 'ro',
          metadata: {
            checks: checks.map(c => c.command),
            ruleProof,
          },
        },
        { by: 'merge-queue' }
      );
      return job.id;
    },
  });
  const old = await queue.lease({ nodeId: 'old' });
  assert.equal(old, null, 'a node that cannot prove rules gets no such job');
  const job = await queue.lease({ nodeId: 'n', ruleProof: true });
  assert.ok(job);
  return (proofResult, more) =>
    queue.complete(job.id, job.leaseToken, {
      ...more,
      metadata: { proofResult },
    });
}

/** @param {number} line - Made-up line
 * @returns {string} Its name */
const place = line => `${'0'.repeat(16)}.${line}`;
/** @param {number} count - How many probes
 * @param {{file?:string,from?:number}} [where] - Changed file and first line
 * @returns {ProofResult} A passed proof */
const passed = (count, { file = 'src/a.mjs', from: start = 1 } = {}) => ({
  state: 'passed',
  caught: Array.from({ length: count }, (_, i) => ({
    file,
    line: i + start,
    place: place(i + start),
    from: '&&',
    to: '||',
  })),
  unnoticed: [],
  unclear: [],
});
/** @type {ProofResult} */
const missed = {
  ...passed(1),
  state: 'missed',
  missed: {
    file: 'src/b.mjs',
    line: 7,
    place: place(7),
    from: 'true',
    to: 'false',
    checks: ['unit'],
  },
};

it('stores a passed proof, counts it as failures and leaves trust to a person', async () => {
  await using t = await createTestServices();
  const { projects } = t.services;
  const { id, digest, shadow } = await observed(t.services);
  const [before] = await projects.checkRules(id);
  assert.ok(before.missing.probes > 0 && before.missing.failures > 0);
  const end = await proving(t.services, id, digest);
  const [running] = await projects.checkRules(id);
  assert.equal(running.lastProof?.state, 'running');
  await assert.rejects(proving(t.services, id, digest), /already proves/);
  // A shadow of such a job is evidence of nothing.
  const done = await end(passed(before.required.probes), { shadow });
  assert.equal(done.metadata.checkShadow, undefined);
  const [after] = await projects.checkRules(id);
  assert.equal(after.lastProof?.state, 'passed');
  assert.deepEqual(after.missing, {
    probes: 0,
    failures: 0,
    jobs: before.missing.jobs,
  });
  assert.equal(after.jobs, 0);
  assert.equal(after.status, 'draft');
});

it('shows a missed change with its line and keeps the rule a draft for good', async () => {
  await using t = await createTestServices();
  const { projects, kv } = t.services;
  const { id, digest } = await observed(t.services);
  await kv.set('check.rules', id, {
    [digest]: {
      ...draft,
      status: 'trusted',
    },
  });
  const end = await proving(t.services, id, digest);
  await end(missed);
  const [view] = await projects.checkRules(id);
  const states = await kv.get('check.rules', id);
  assert.equal(states[digest].status, 'draft');
  assert.equal(view.proven, false);
  assert.equal(view.probes, 0);
  assert.equal(view.misses[0].at, 'src/b.mjs:7');
  assert.equal(view.lastProof?.missed?.line, 7);
  await assert.rejects(proving(t.services, id, digest), /revision/);
  const alerts = await t.store.all("SELECT * FROM events WHERE type='alert'");
  assert.equal(alerts.length, 1);
});

it('collects probes over several jobs, each line once', async () => {
  await using t = await createTestServices();
  const { projects, jobs } = t.services;
  const { id, digest } = await observed(t.services);
  const [{ required }] = await projects.checkRules(id);
  assert.equal(required.probes, 6);
  const [extra] = passed(1, { from: 50 }).caught;
  const steps = [
    {
      result: { ...passed(2), state: 'paused', unnoticed: [extra] },
      probes: 2,
    },
    // The same lines count once.
    { result: { ...passed(3), state: 'short' }, probes: 3 },
    { result: { ...passed(0), state: 'unclean', failed: ['unit'] }, probes: 3 },
    { result: passed(3, { from: 4 }), probes: 6 },
  ];
  for (const [i, { result, probes }] of steps.entries()) {
    const end = await proving(t.services, id, digest);
    const [open] = await projects.checkRules(id);
    const { metadata } = await jobs.get(String(open.lastProof?.job));
    const { ruleProof } = metadata;
    assert.equal(ruleProof.probes, 6 - (steps[i - 1]?.probes ?? 0));
    assert.equal(ruleProof.done?.length ?? 0, steps[i - 1]?.probes ?? 0);
    if (i === 2) {
      // Once every line was tried, the unnoticed ones get another chance.
      assert.deepEqual(ruleProof.unnoticed, []);
    }
    if (i === 1) {
      assert.deepEqual(ruleProof.unnoticed, [`src/a.mjs:${place(50)}`]);
    }
    const done = await end(result);
    assert.equal(done.metadata.proofResult.caught, result.caught.length);
    const [view] = await projects.checkRules(id);
    assert.equal(view.probes, probes);
    assert.equal(view.lastProof?.state, result.state);
    assert.equal('done' in view, false);
  }
  await assert.rejects(proving(t.services, id, digest), /no more probes/);
});

for (const [why, result] of /** @type {const} */ ([
  ['files of another kind', passed(9, { file: 'docs/a.mjs' })],
  ['files nobody can probe', passed(9, { file: 'src/a.md' })],
  [
    'the same line twice',
    { ...passed(2), caught: [...passed(1).caught, ...passed(1).caught] },
  ],
  ['a line beyond any file', passed(9, { from: 9_000_000_000 })],
  [
    'an unknown change',
    { ...passed(1), caught: [{ ...passed(1).caught[0], from: 'x', to: 'x' }] },
  ],
  [
    'an unknown check',
    { ...missed, missed: { ...missed.missed, checks: ['other'] } },
  ],
  ['a miss without its place', { ...passed(9), state: 'missed' }],
  ['a clean run that failed', { ...passed(9), state: 'unclean' }],
  ['another shape', { ...passed(9), junk: 'x'.repeat(5_000_000) }],
  ['more than one job can try', passed(300)],
  ['no result', undefined],
])) {
  it(`gives no credit for ${why} and stores nothing of it`, async () => {
    await using t = await createTestServices();
    const { id, digest } = await observed(t.services);
    const end = await proving(t.services, id, digest);
    const done = await end(result);
    assert.equal(done.metadata.proofResult, undefined);
    const [view] = await t.services.projects.checkRules(id);
    assert.equal(view.lastProof?.state, 'ended');
    assert.equal(view.probes, 0);
    assert.equal(view.misses.length, 0);
    // It can be asked for again.
    await proving(t.services, id, digest);
  });
}

it('takes a result only from a proof job of the merge queue', async () => {
  await using t = await createTestServices();
  const { queue, projects, kv } = t.services;
  const { id, digest } = await observed(t.services);
  const job = await queue.enqueue(
    {
      project: id,
      title: 'mine',
      prompt: 'x',
      metadata: { ruleProof: { digest, probes: 6 } },
    },
    { by: 'agent' }
  );
  await kv.set('check.rules', id, {
    [digest]: { ...draft, lastProof: { job: job.id } },
  });
  const leased = await queue.lease({ nodeId: 'n' });
  assert.ok(leased);
  const done = await queue.complete(leased.id, leased.leaseToken, {
    metadata: { proofResult: passed(6) },
  });
  assert.equal(done.metadata.proofResult, undefined);
  const [view] = await projects.checkRules(id);
  assert.equal(view.probes, 0);
});

it('cannot be started again like another job', async () => {
  await using t = await createTestServices();
  const { queue, projects } = t.services;
  const { id, digest } = await observed(t.services);
  await proving(t.services, id, digest);
  const [{ lastProof }] = await projects.checkRules(id);
  const job = String(lastProof?.job);
  const actor = { by: 'admin' };
  await queue.cancel(job, actor);
  for (const again of [
    () => queue.retry(job, actor),
    () => queue.resume(job, actor),
    () => queue.rerun(job, actor),
    () =>
      runAgain(t.services, job, { actor }, () => assert.fail('Queued a job')),
  ]) {
    await assert.rejects(again(), /Start a new one/);
  }
  const [view] = await projects.checkRules(id);
  assert.equal(view.lastProof?.state, 'ended');
  await proving(t.services, id, digest);
});

it('drops a late result once the rule, a check or the job is another one', async () => {
  await using t = await createTestServices();
  const { projects, kv } = t.services;
  const { id, digest } = await observed(t.services);
  const project = await projects.get(id);
  const providerOverrides = /** @type {any} */ (project.providerOverrides);
  const listed = await kv.get('check.catalog', id);
  const changes = [
    () =>
      kv.set('check.catalog', id, [
        { ...listed[0], rule: { ...rule, why: 'x' } },
      ]),
    () =>
      projects.update(id, {
        providerOverrides: {
          checkSelection: { checks: [checks[0], { ...checks[1], max: 5 }] },
          mergeQueue: { checks: checks.map(c => c.command) },
        },
      }),
    () =>
      kv.set('check.rules', id, {
        [digest]: {
          status: 'draft',
          jobs: 0,
          failures: 0,
          probes: 0,
          misses: [],
          lastProof: { job: 'newer' },
        },
      }),
    () =>
      projects.decideCheck(id, { digest, action: 'retire' }, async () => {}),
  ];
  for (const change of changes) {
    await kv.set('check.catalog', id, listed);
    await projects.update(id, { providerOverrides });
    await kv.set('check.rules', id, {});
    const end = await proving(t.services, id, digest);
    await change();
    await end(passed(6));
    const states = await kv.get('check.rules', id);
    assert.equal(states[digest].probes, 0, String(change));
    assert.equal(states[digest].lastProof?.state, undefined);
  }
});

it('asks for more jobs instead of probes that nobody can have', async () => {
  await using t = await createTestServices();
  const { projects, kv } = t.services;
  const { id, digest } = await observed(t.services, { match: ['docs/**'] });
  const [docs] = await projects.checkRules(id);
  assert.equal(docs.probeable, 'none');
  assert.equal(docs.required.probes, 0);
  await assert.rejects(proving(t.services, id, digest), /no more probes/);
  const [row] = await kv.get('check.catalog', id);
  /** @param {object} state - Evidence of earlier jobs
   * @param {string} [probeable] - What the last job says
   * @returns {Promise<{probes:number,jobs:number}>} Required evidence */
  const required = async (state, probeable) => {
    await kv.set('check.catalog', id, [{ ...row, probeable }]);
    await kv.set('check.rules', id, { [digest]: { ...draft, ...state } });
    const [view] = await projects.checkRules(id);
    const { probes, jobs } = view.required;
    return { probes, jobs };
  };
  const all = await required({}, 'all');
  assert.deepEqual(docs.required.jobs, all.jobs + 2 * all.probes);
  // Another branch has code of this kind. An older node does not say.
  const elsewhere = await required({ probeable: 'all' }, 'none');
  assert.deepEqual(elsewhere, all);
  const older = await required({});
  assert.deepEqual(older, all);
  // One script among other files has only so many lines to change.
  const some = await required({ probes: 2 }, 'some');
  assert.deepEqual(some, all);
  const exhausted = { probes: 2, exhausted: true };
  const mixed = await required(exhausted, 'some');
  assert.deepEqual(mixed, { probes: 2, jobs: all.jobs + 2 * (all.probes - 2) });
  const code = await required(exhausted, 'all');
  assert.deepEqual(code, all);
});

it('needs as many caught changes as there are unclear ones', async () => {
  await using t = await createTestServices();
  const { projects } = t.services;
  const { id, digest } = await observed(t.services);
  const unclear = passed(8, { from: 100 }).caught;
  const steps = [
    { ...passed(3), state: 'paused', unclear },
    // The same places again are not more of them.
    { ...passed(3, { from: 4 }), state: 'paused', unclear: unclear.slice(2) },
  ];
  for (const result of steps) {
    const end = await proving(t.services, id, digest);
    await end(result);
  }
  const [view] = await projects.checkRules(id);
  assert.equal(view.unclear, 8);
  assert.deepEqual([view.probes, view.required.probes], [6, 8]);
  const end = await proving(t.services, id, digest);
  // One of them is caught after all.
  await end(passed(1, { from: 100 }));
  const [after] = await projects.checkRules(id);
  assert.deepEqual([after.unclear, after.missing.probes], [7, 0]);
});

it('replaces probes by jobs once a job found no more lines', async () => {
  await using t = await createTestServices();
  const { projects, kv } = t.services;
  const { id, digest } = await observed(t.services);
  const [row] = await kv.get('check.catalog', id);
  await kv.set('check.catalog', id, [{ ...row, probeable: 'some' }]);
  const [before] = await projects.checkRules(id);
  const end = await proving(t.services, id, digest);
  await end({ ...passed(2), state: 'short' });
  const [view] = await projects.checkRules(id);
  assert.deepEqual(view.required, {
    ...before.required,
    probes: 2,
    jobs: before.required.jobs + 2 * 4,
  });
});

it('keeps at most 500 places that do not count', async () => {
  await using t = await createTestServices();
  const { projects, kv } = t.services;
  const { id, digest } = await observed(t.services);
  for (const from of [1000, 2000, 3000]) {
    const end = await proving(t.services, id, digest);
    const { caught: unnoticed } = passed(200, { from });
    await end({ ...passed(0), state: 'paused', unnoticed });
  }
  const states = await kv.get('check.rules', id);
  const { unnoticed } = states[digest];
  assert.equal(unnoticed.length, 500);
  assert.equal(unnoticed.at(-1), `src/a.mjs:${place(3199)}`);
  const [view] = await projects.checkRules(id);
  assert.equal(view.probes, 0);
});

it('forgets the evidence of rules that no job lists for 90 days', async () => {
  await using t = await createTestServices();
  const { kv, queue } = t.services;
  const { id, digest, shadow } = await observed(t.services);
  const miss = { job: 'j', check: 'unit' };
  await kv.set('check.rules', id, {
    [digest]: { ...draft, jobs: 1 },
    trusted: { ...draft, status: 'trusted' },
    retired: { ...draft, status: 'retired' },
    old: { ...draft, jobs: 7 },
    missed: { ...draft, jobs: 7, misses: [{ ...miss, rule: 'code' }] },
    gone: { ...draft, misses: [{ ...miss, rule: 'other' }] },
  });
  /** @returns {Promise<Record<string,{jobs:number,misses:object[]}>>} Evidence after a job */
  const work = async () => {
    await queue.enqueue(
      { project: id, title: 'work', prompt: 'x' },
      { by: 'a' }
    );
    const job = await queue.lease({ nodeId: 'n' });
    assert.ok(job);
    await queue.complete(job.id, job.leaseToken, { shadow });
    return kv.get('check.rules', id);
  };
  await work();
  t.clock.advance(80 * DAY_MS);
  const all = await work();
  assert.equal(Object.keys(all).length, 6);
  t.clock.advance(11 * DAY_MS);
  const states = await work();
  assert.deepEqual(
    Object.keys(states).toSorted(),
    [digest, 'gone', 'missed', 'retired', 'trusted'].toSorted()
  );
  assert.equal(states.missed.jobs, 0);
  assert.equal(states.missed.misses.length, 1);
});
