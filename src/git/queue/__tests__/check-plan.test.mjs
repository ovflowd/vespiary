import assert from 'node:assert/strict';
import { it } from 'node:test';

import { localItem } from '#services/check-results.mjs';
import { rowsOf, saveResults } from '#services/check-rows.mjs';
import { planQuestion } from '#services/review/plan-question.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { processProject } from '../processor.mjs';
import {
  activateGrant,
  entriesOf,
  filesAt,
  lab,
  settle,
  submitAll,
} from './queue-lab.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Lab } from './queue-lab.mjs' */

const test = ['npm', 'test'];
const e2e = ['npm', 'run', 'e2e'];
const red = `1-${'b'.repeat(64)}`;
const script = (/** @type {string} */ name) => ['npm', 'run', name];
const report =
  'APPROVED\n\n```vespiary-plan\ne2e: skip 97 No page reads it.\n```\n```vespiary-review\n{}\n```';

/** @param {Lab} repo - Queue
 * @param {string[][]} checks - Commands
 * @param {(command:string[])=>boolean} [fails] - Which of them fail */
function measure(repo, checks, fails = () => false) {
  repo.hooks.checkRuns = checks.map((command, index) => ({
    command: JSON.stringify(command),
    index,
    code: Number(fails(command)),
    reason: 'exit',
    durationMs: 300_000,
  }));
}

/** A queue with a list of steps, each of them with twelve passing results.
 * @param {TestServices} t - Scratch home
 * @param {{name:string,command:string[]}[]} [steps] - The list
 * @returns {Promise<{repo:Lab,broken:Set<string>}>} The queue, and the
 * commands that fail from now on */
async function planned(t, steps = [{ name: 'e2e', command: e2e }]) {
  const repo = await lab(t, {
    checks: [test, ...steps.map(step => step.command)],
  });
  const { p, hooks, ctx } = repo;
  // Only the pass of a node that is known to be no satellite counts.
  for (const id of ['node', ctx.nodeId]) {
    await t.store.run(
      "INSERT INTO nodes(id,name,role,version,started_at,last_seen_at) VALUES(?,?,'member','0.3.0',1,1)",
      [id, `${id}-name`]
    );
  }
  const broken = new Set();
  // The test's own commit fails them, the target does not.
  hooks.check = async (ref, job) => {
    const checks = /** @type {string[][]} */ (job.metadata.checks);
    const files = await filesAt(repo, ref);
    const fails = (/** @type {string[]} */ command) =>
      files.includes('a') && broken.has(command.join(' '));
    measure(repo, checks, fails);
    return checks.map(command => (fails(command) ? red : 'ok'));
  };
  const { projects } = t.services;
  const checkSteps = {
    steps: steps.map(step => ({ run: 'when-it-matters', ...step })),
  };
  const current = await projects.get(p.id);
  repo.p = await projects.update(p.id, {
    providerOverrides: { ...current.providerOverrides, checkSteps },
  });
  await activateGrant({ ctx, p: repo.p });
  for (const { command } of steps) {
    await seed(t, repo, command);
  }
  return { repo, broken };
}

/** @param {TestServices} t - Scratch home
 * @param {Lab} repo - Queue
 * @param {string[]} command - Check
 * @param {{run:string,sha:string,at:number}} on - A commit on which it passed */
async function passed(t, { p }, command, on) {
  const source = {
    ...on,
    project: p.id,
    job: null,
    node: '',
    branch: 'main',
    event: '',
    landed: true,
  };
  const step = {
    item: localItem(command),
    kind: /** @type {const} */ ('local'),
    name: command.join(' '),
    result: /** @type {const} */ ('passed'),
    durationMs: 300_000,
    failures: null,
    tests: [],
  };
  await saveResults(t, rowsOf(source, [step]));
}

/** @param {TestServices} t - Scratch home
 * @param {Lab} repo - Queue
 * @param {string[]} command - Check that passed on twelve commits */
async function seed(t, repo, command) {
  for (let i = 0; i < 12; i++) {
    await passed(t, repo, command, {
      run: `old${i}`,
      sha: String(i).padStart(40, '0'),
      at: repo.ctx.clock.now() - 1000 + i,
    });
  }
}

/** @param {Lab} repo - Queue
 * @param {string} name - New file
 * @param {{text?:string,files?:Record<string,string>}} [change] - The review and
 * what else the change holds
 * @returns {Promise<string>} Approved work, reviewed with a plan */
async function submit(repo, name, { text = report, files } = {}) {
  const ids = await submitAll(repo, [name], files && { [name]: files });
  await repo.t.store.run(
    "UPDATE jobs SET result_summary=? WHERE kind='review' AND parent_id=?",
    [text, ids[name]]
  );
  return ids[name];
}

/** @param {Lab} repo - Queue
 * @param {string} id - Work
 * @returns {Promise<any>} Its entry once it settled */
async function settled(repo, id) {
  await settle(repo);
  // What came of the plan is read in the next pass.
  await processProject(repo.ctx, repo.p);
  const entries = await entriesOf(repo);
  return entries.get(id);
}

/** @param {Lab} repo - Queue
 * @returns {Promise<any>} The stored plans */
const plans = repo => repo.t.services.kv.get('checks.plans', repo.p.id);

for (const driver of DRIVERS) {
  it(`shows a plan, runs every check and finds it held (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { repo } = await planned(t);
    const deps = { ...t, settings: t.services.settings };
    const question = await planQuestion(/** @type {any} */ (deps), repo.p);
    assert.match(
      String(question),
      /- e2e: npm run e2e \(about 5 min; failed on 0 of 12 landed commits/
    );
    const id = await submit(repo, 'a');
    const entry = await settled(repo, id);
    assert.equal(entry.state, 'landed', entry.reason);
    assert.equal(entry.plan.candidate, entry.candidate);
    assert.deepEqual(
      entry.plan.left.map((/** @type {any} */ item) => [
        item.name,
        item.how,
        item.sure,
      ]),
      [['e2e', 'skip', 97]]
    );
    assert.equal(entry.plan.sure, 97);
    const check = await t.services.jobs.get(entry.checks.at(-1));
    assert.deepEqual(check.metadata.checks, [test, e2e]);
    const stored = await plans(repo);
    assert.equal(stored.list[0].left[0].end, 'held');
    assert.deepEqual(stored.wrong, []);
  });

  it(`counts a plan that a failed check proves wrong, and keeps that check (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { repo, broken } = await planned(t);
    broken.add('npm run e2e');
    const id = await submit(repo, 'a');
    const failed = await settled(repo, id);
    assert.equal(failed.state, 'failed');
    assert.deepEqual(failed.plan.wrong, ['e2e']);
    const stored = await plans(repo);
    assert.equal(stored.wrong[0].times, 1);
    broken.clear();
    const later = await submit(repo, 'b');
    const next = await settled(repo, later);
    assert.deepEqual(next.plan.left, []);
    assert.match(next.plan.kept[0].why, /wrongly left out/);
  });

  it(`runs after landing what nothing ran, and marks that landing (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { repo, broken } = await planned(t);
    const id = await submit(repo, 'a');
    const entry = await settled(repo, id);
    const lint = ['npm', 'run', 'lint'];
    const { checkHistory } = t.services;
    // What the queue will do once it follows a plan.
    await checkHistory.notePlan(repo.p.id, {
      entry: id,
      sha: entry.candidate,
      branch: 'main',
      folder: '',
      left: [
        { name: 'lint', items: [localItem(lint)], run: lint, estimated: true },
      ],
    });
    await checkHistory.planLanded(repo.p.id, 'main', {
      commits: [entry.candidate],
      ran: {},
    });
    broken.add('npm run lint');
    await processProject(repo.ctx, repo.p);
    const queued = await plans(repo);
    const { job } = queued.list.at(-1);
    const check = await t.services.jobs.get(job);
    // Pinned to the leader, not to the node that did the work.
    assert.equal(check.nodeAffinity, repo.ctx.nodeId);
    repo.hooks.nodes = ['node', repo.ctx.nodeId];
    assert.deepEqual(check.metadata.checks, [lint]);
    assert.equal(check.baseRef, entry.candidate);
    // A later commit that passes meanwhile says nothing about this one.
    const next = { run: 'next', sha: 'f'.repeat(40), at: repo.ctx.clock.now() };
    await passed(t, repo, lint, { ...next, at: next.at + 1 });
    await processProject(repo.ctx, repo.p);
    const meanwhile = await plans(repo);
    assert.equal(meanwhile.list.at(-1).left.at(-1).end, undefined);
    await repo.serve();
    for (let pass = 0; pass < 2; pass++) {
      await processProject(repo.ctx, repo.p);
    }
    const stored = await plans(repo);
    assert.equal(stored.list.at(-1).left.at(-1).end, 'wrong');
    const after = await entriesOf(repo);
    assert.deepEqual(after.get(id)?.plan?.wrong, ['lint']);
    const alerts = await t.store.all(
      "SELECT CAST(data AS TEXT) AS data FROM events WHERE CAST(data AS TEXT) LIKE '%checks.left-out%'"
    );
    assert.equal(alerts.length, 1);
    const sha = entry.candidate.slice(0, 12);
    assert.ok(
      alerts[0].data.includes(`lint failed on ${sha}, but ${sha} was thought`),
      alerts[0].data
    );
  });

  it(`reads the patterns and the named files from the candidate (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const names = ['met', 'dead', 'quiet', 'some', 'gone'];
    const more = {
      met: { when: ['a'] },
      dead: { when: ['nothing/**'] },
      quiet: { when: ['targ*'] },
      some: { subset: ['node', '{files}'], tests: ['targ*'] },
      gone: { subset: ['node', '{files}'], tests: ['targ*'] },
    };
    const { repo } = await planned(
      t,
      names.map(name => ({
        name,
        command: script(name),
        ...more[/** @type {keyof typeof more} */ (name)],
      }))
    );
    const lines = [
      'met: skip 100',
      'dead: skip 100',
      'quiet: skip 100',
      'some: only 100 target',
      'gone: only 100 targets',
    ];
    const text = `APPROVED\n\n\`\`\`vespiary-plan\n${lines.join('\n')}\n\`\`\`\n\`\`\`vespiary-review\n{}\n\`\`\``;
    const id = await submit(repo, 'a', { text });
    const { plan } = await settled(repo, id);
    assert.deepEqual(
      plan.left.map((/** @type {any} */ item) => [item.name, item.files]),
      [
        ['quiet', undefined],
        ['some', ['target']],
      ]
    );
    assert.deepEqual(
      plan.kept.map((/** @type {any} */ item) => item.name),
      ['met', 'dead', 'gone']
    );
  });

  it(`runs every check for a change of a manifest (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { repo } = await planned(t);
    const files = { 'package.json': '{"version":"1.0.0"}\n' };
    const id = await submit(repo, 'a', { files });
    const { plan } = await settled(repo, id);
    assert.deepEqual(plan.left, []);
    assert.equal(plan.kept[0].why, 'the change touches package.json');
  });

  it(`runs every check for a manifest that needs no approval (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { repo } = await planned(t);
    const files = { 'mix.exs': 'defmodule A do\nend\n' };
    const id = await submit(repo, 'a', { files });
    const { plan } = await settled(repo, id);
    assert.deepEqual(plan.left, []);
    assert.equal(plan.kept[0].why, 'the change touches mix.exs');
  });

  it(`plans nothing without a list (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const repo = await lab(t, { checks: [test] });
    const id = await submit(repo, 'a');
    const entry = await settled(repo, id);
    assert.equal(entry.state, 'landed', entry.reason);
    assert.equal(entry.plan, undefined);
    const stored = await plans(repo);
    assert.equal(stored, undefined);
  });
}
