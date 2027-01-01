import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';
import { isDeepStrictEqual } from 'node:util';

import { DAY_MS } from '#core/constants.mjs';
import { localItem } from '#services/check-results.mjs';
import { rowsOf, saveResults } from '#services/check-rows.mjs';
import { planQuestion } from '#services/review/plan-question.mjs';
import { addOwner, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { control } from '../control.mjs';
import { digest, laneKey } from '../policy.mjs';
import { processProject } from '../processor.mjs';
import { targetOf } from './merge-repo.mjs';
import {
  activateGrant,
  entriesOf,
  filesAt,
  lab,
  settle,
  submitAll,
} from './queue-lab.mjs';

/** As an owner who confirmed it: `skipAlone` takes one. */
const OWNER = { confirmLoosening: async () => {} };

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
 * @param {Record<string,unknown>} [policy] - Other settings of the queue
 * @returns {Promise<{repo:Lab,broken:Set<string>}>} The queue, and the
 * commands that fail from now on */
async function planned(t, steps = [{ name: 'e2e', command: e2e }], policy) {
  const repo = await lab(t, {
    checks: [test, ...steps.map(step => step.command)],
    ...policy,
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
    steps: steps.map(step => ({
      run: 'when-it-matters',
      skipAlone: true,
      ...step,
    })),
  };
  const current = await projects.get(p.id);
  repo.p = await projects.update(
    p.id,
    { providerOverrides: { ...current.providerOverrides, checkSteps } },
    OWNER
  );
  if (policy?.approvalMode !== 'per-entry') {
    await activateGrant({ ctx, p: repo.p });
  }
  // The leader runs what is left out, and checks what may land by itself.
  repo.hooks.nodes = ['node', ctx.nodeId];
  // Of a check that picks its own tests, the runs of all of it count.
  for (const { command, whole } of /** @type {any[]} */ (steps)) {
    await seed(t, repo, whole ?? command);
  }
  return { repo, broken };
}

/** @param {TestServices} t - Scratch home
 * @param {Lab} repo - Queue
 * @param {string[]} command - Check
 * @param {{run:string,sha:string,at:number,result?:'passed'|'failed'}} on - A
 * commit on which it passed, or ended as said */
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
    result: on.result ?? 'passed',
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
 * @param {string} [state] - Where it stops, if not at an end
 * @returns {Promise<any>} Its entry once it settled */
async function settled(repo, id, state) {
  const reached = async () => {
    const entries = await entriesOf(repo);
    const entry = entries.get(id);
    return entry?.state === state && Boolean(entry?.decisionRef);
  };
  await settle(repo, state ? reached : undefined);
  // What came of the plan is read in the next pass.
  await processProject(repo.ctx, repo.p);
  const entries = await entriesOf(repo);
  return entries.get(id);
}

/** @param {Lab} repo - Queue
 * @returns {Promise<any>} The stored plans */
const plans = repo => repo.t.services.kv.get('checks.plans', repo.p.id);

/** @param {Lab} repo - Queue
 * @param {any} entry - Judged work
 * @returns {Promise<unknown>} The commands of the check of its candidate */
async function ranOf(repo, entry) {
  const job = await repo.t.services.jobs.get(entry.checks.at(-1));
  return job.metadata.checks;
}

/** @param {Lab} repo - Queue
 * @param {string} kind - Of an alert
 * @returns {Promise<string[]>} Its alerts */
async function alerts(repo, kind) {
  const rows = await repo.t.store.all(
    'SELECT CAST(data AS TEXT) AS data FROM events'
  );
  return rows.map(row => row.data).filter(data => data.includes(kind));
}

/** @param {Lab} repo - Queue
 * @returns {Promise<void>} Once what was left out has run and was read */
async function after(repo) {
  for (let pass = 0; pass < 3; pass++) {
    await repo.serve();
    await processProject(repo.ctx, repo.p);
  }
}

/** @param {TestServices} t - Scratch home
 * @param {Lab} repo - Queue */
async function repairsOn(t, repo) {
  const { projects } = t.services;
  const { providerOverrides } = await projects.get(repo.p.id);
  repo.p = await projects.update(repo.p.id, {
    providerOverrides: { ...providerOverrides, ciRepair: { enabled: true } },
  });
}

/** @param {Lab} repo - Queue
 * @returns {Promise<any>} As `after`, but with the repair left to the test,
 * which gets it as it was leased */
async function afterButRepair(repo) {
  let repair;
  for (let pass = 0; pass < 3; pass++) {
    await repo.serve(undefined, job => {
      if (job.createdBy !== 'ci-repair') {
        return false;
      }
      repair = job;
      return true;
    });
    await processProject(repo.ctx, repo.p);
  }
  return repair;
}

/** @param {any} job - Leased
 * @returns {boolean} Whether it runs after a landing what `e2e` left out */
const isLater = job => isDeepStrictEqual(job.metadata.checks, [e2e]);

/** Land work whose run after landing goes on until `release`.
 * @param {Lab} repo - Queue
 * @param {string} name - New file
 * @returns {Promise<string>} The work */
async function landedWhileRunning(repo, name) {
  const id = await submit(repo, name);
  for (let pass = 0; pass < 20; pass++) {
    await processProject(repo.ctx, repo.p);
    await repo.serve(undefined, isLater);
    const stored = await plans(repo);
    if (stored?.list[0]?.job) {
      await repo.serve(undefined, isLater);
      break;
    }
  }
  return id;
}

/** Another landing moves the target, then a person approves what they were
 * asked about.
 * @param {Lab} repo - Queue
 * @param {any} entry - Waiting for a decision */
async function approveAfterAMove(repo, { id, candidate, base }) {
  await repo.work('fetch', '-q', 'origin');
  await repo.work('switch', '-qfC', 'moved', 'origin/main');
  await repo.commit('moved on', { moved: 'x\n' });
  await repo.work('push', '-q', 'origin', 'HEAD:main');
  await approve(repo, { id, candidate, base });
}

/** A person approves what they were asked about.
 * @param {Lab} repo - Queue
 * @param {any} entry - Waiting for a decision */
async function approve(repo, { id, candidate, base }) {
  await addOwner(repo.t, 'owner');
  const input = { action: /** @type {const} */ ('approve'), id, candidate };
  await control(repo.ctx, { ...input, expected: base }, 'person:owner', true);
}

for (const driver of DRIVERS) {
  it(`keeps a check that is red on the target, for any part of the code (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { repo } = await planned(t, [
      /** @type {any} */ ({
        name: 'e2e',
        command: e2e,
        run: 'after-landing',
      }),
    ]);
    // What lands first breaks it, for everything built on it.
    repo.hooks.check = async (ref, job) => {
      const checks = /** @type {string[][]} */ (job.metadata.checks);
      const tree = await repo.run('ls-tree', '-r', '--name-only', ref);
      const fails = (/** @type {string[]} */ command) =>
        tree.includes('src/a') && command[2] === 'e2e';
      measure(repo, checks, fails);
      return checks.map(command => (fails(command) ? red : 'ok'));
    };
    const landed = async (/** @type {string} */ name) => {
      await mkdir(join(repo.root, name.split('/')[0]), { recursive: true });
      t.clock.advance(60_000);
      const id = await submit(repo, name);
      const entry = await settled(repo, id);
      t.clock.advance(60_000);
      await after(repo);
      return entry;
    };
    const first = await landed('src/a');
    assert.equal(first.state, 'landed', first.reason);
    assert.equal(first.plan.left.length, 1);
    for (const name of ['docs/b', 'lib/c']) {
      const entry = await landed(name);
      assert.deepEqual(entry.plan.left, []);
      assert.match(entry.plan.kept[0].why, /has not passed there since/);
      const ran = await ranOf(repo, entry);
      assert.deepEqual(ran, [test, e2e]);
    }
  });

  it(`runs all of a red check that picks its own tests (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const changed = script('test:changed');
    const all = ['node', 'all.mjs'];
    const { repo } = await planned(
      t,
      [
        /** @type {any} */ ({
          name: 'picked',
          command: changed,
          run: 'after-landing',
          selects: true,
          whole: all,
        }),
      ],
      { approvalMode: 'per-entry' }
    );
    const at = repo.ctx.clock.now();
    const on = { run: 'broke', sha: 'e'.repeat(40), at };
    await passed(t, repo, changed, { ...on, result: 'failed' });
    const id = await submit(repo, 'a');
    const entry = await settled(repo, id, 'needs decision');
    const ran = await ranOf(repo, entry);
    assert.deepEqual(ran, [test, all]);
  });

  it(`runs for a rebuilt candidate what its approval did not see (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { repo } = await planned(
      t,
      [
        /** @type {any} */ ({
          name: 'e2e',
          command: e2e,
          run: 'after-landing',
          skipAlone: false,
        }),
      ],
      { approvalMode: 'per-entry' }
    );
    // Nine commits with a result are too few to leave anything out.
    await t.store.run(
      "DELETE FROM check_history WHERE run IN ('old9','old10','old11')"
    );
    const id = await submit(repo, 'a');
    const entry = await settled(repo, id, 'needs decision');
    assert.deepEqual(entry.plan.left, []);
    for (let i = 20; i < 23; i++) {
      const on = { run: `more${i}`, sha: String(i).padStart(40, '0') };
      await passed(t, repo, e2e, { ...on, at: repo.ctx.clock.now() });
    }
    await approveAfterAMove(repo, entry);
    const end = await settled(repo, id);
    assert.equal(end.state, 'landed', end.reason);
    assert.notEqual(end.candidate, entry.candidate);
    const ran = await ranOf(repo, end);
    assert.deepEqual(ran, [test, e2e]);
  });

  it(`asks again about a rebuilt candidate that a satellite checked (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { repo } = await planned(t, undefined, {
      approvalMode: 'per-entry',
    });
    await t.store.run("UPDATE nodes SET role='satellite' WHERE id='node'");
    const id = await submit(repo, 'a');
    const entry = await settled(repo, id, 'needs decision');
    await approveAfterAMove(repo, entry);
    // Enough passes to rebuild, check and decide, and to land if it may.
    for (let pass = 0; pass < 8; pass++) {
      await processProject(repo.ctx, repo.p);
      await repo.serve();
    }
    const entries = await entriesOf(repo);
    const next = /** @type {any} */ (entries.get(id));
    assert.notEqual(next.candidate, entry.candidate);
    assert.equal(next.state, 'needs decision', next.reason);
    assert.match(next.needsLook, /a satellite ran/);
  });

  it(`names the failed command of a shortened list (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const lint = script('lint');
    const { repo, broken } = await planned(t, [
      /** @type {any} */ ({
        name: 'e2e',
        command: e2e,
        run: 'after-landing',
      }),
      /** @type {any} */ ({ name: 'lint', command: lint, run: 'always' }),
    ]);
    broken.add('npm run lint');
    const id = await submit(repo, 'a');
    const entry = await settled(repo, id);
    assert.equal(entry.state, 'failed');
    assert.equal(entry.reason, 'New failures in checks `npm run lint`');
  });

  it(`tells when a left-out check ends without a result (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { repo } = await planned(t);
    const id = await submit(repo, 'a');
    const entry = await settled(repo, id);
    assert.equal(entry.state, 'landed', entry.reason);
    // As a change that makes its own check hang.
    repo.hooks.check = async () => undefined;
    repo.hooks.crash = 'The job ran out of time';
    await after(repo);
    const told = await alerts(repo, 'checks.left-out');
    assert.equal(told.length, 1);
    assert.match(told[0], /e2e ran after .* ended without a result/);
  });

  it(`keeps a check whose run after landing was cancelled (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { repo } = await planned(t);
    const firstId = await submit(repo, 'a');
    const first = await settled(repo, firstId);
    assert.equal(first.plan.left.length, 1);
    const stored = await plans(repo);
    await t.services.queue.cancel(stored.list[0].job, { by: 'person:owner' });
    await processProject(repo.ctx, repo.p);
    const entryId = await submit(repo, 'b');
    const entry = await settled(repo, entryId);
    assert.equal(entry.state, 'landed', entry.reason);
    assert.deepEqual(entry.plan.left, []);
    assert.match(entry.plan.kept[0].why, /no later result/);
  });

  it(`keeps a check red when an older commit passes it late (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { repo } = await planned(t);
    repo.hooks.check = async (ref, job) => {
      const checks = /** @type {string[][]} */ (job.metadata.checks);
      const tree = await repo.run('ls-tree', '-r', '--name-only', ref);
      const fails = (/** @type {string[]} */ command) =>
        tree.includes('lib/b') && command[2] === 'e2e';
      measure(repo, checks, fails);
      return checks.map(command => (fails(command) ? red : 'ok'));
    };
    for (const folder of ['lib', 'docs']) {
      await mkdir(join(repo.root, folder));
    }
    await landedWhileRunning(repo, 'lib/a');
    t.clock.advance(60_000);
    // Git removes a folder with its last file.
    await mkdir(join(repo.root, 'lib'), { recursive: true });
    const brokeId = await submit(repo, 'lib/b');
    const broke = await settled(repo, brokeId);
    assert.equal(broke.plan.left.length, 1);
    t.clock.advance(60_000);
    await after(repo);
    t.clock.advance(60_000);
    await repo.release();
    await after(repo);
    // Another part of the code, so only the red target keeps the check.
    await mkdir(join(repo.root, 'docs'), { recursive: true });
    const entryId = await submit(repo, 'docs/c');
    const entry = await settled(repo, entryId);
    assert.deepEqual(entry.plan.left, []);
    assert.match(entry.plan.kept[0].why, /has not passed there since/);
  });

  it(`runs what failed elsewhere while a candidate waited to land (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { repo } = await planned(t);
    // It fails after the first landing only.
    repo.hooks.check = async (ref, job) => {
      const checks = /** @type {string[][]} */ (job.metadata.checks);
      const later = isLater(job);
      measure(repo, checks, () => later);
      return checks.map(() => (later ? red : 'ok'));
    };
    await landedWhileRunning(repo, 'a');
    const id = await submit(repo, 'b');
    let entry;
    for (let pass = 0; pass < 20; pass++) {
      await processProject(repo.ctx, repo.p);
      const entries = await entriesOf(repo);
      entry = /** @type {any} */ (entries.get(id));
      if (entry?.state === 'checking' && entry.plan) {
        break;
      }
      await repo.serve(undefined, isLater);
    }
    assert.equal(entry.plan.left.length, 1);
    await repo.release();
    // It starts over, after the pause that the queue takes for that.
    for (let pass = 0; pass < 8; pass++) {
      await processProject(repo.ctx, repo.p);
      await repo.serve();
      t.clock.advance(60_000);
    }
    const end = await settled(repo, id);
    assert.equal(end.state, 'landed', end.reason);
    assert.deepEqual(end.plan.left, []);
    const ran = await ranOf(repo, end);
    assert.deepEqual(ran, [test, e2e]);
  });

  it(`leaves a check out and runs it after landing (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { repo } = await planned(t);
    const deps = { ...t, ...t.services };
    const question = await planQuestion(/** @type {any} */ (deps), repo.p);
    assert.match(
      String(question),
      /- e2e: npm run e2e \(about 5 min; failed on 0 of 12 landed commits/
    );
    const id = await submit(repo, 'a');
    const entry = await settled(repo, id);
    assert.equal(entry.state, 'landed', entry.reason);
    assert.equal(entry.plan.candidate, entry.candidate);
    assert.equal(entry.plan.followed, true);
    assert.deepEqual(
      entry.plan.left.map((/** @type {any} */ item) => [
        item.name,
        item.how,
        item.sure,
      ]),
      [['e2e', 'skip', 97]]
    );
    assert.deepEqual(entry.plan.left[0].proof, { held: 0, tried: 0 });
    const ran = await ranOf(repo, entry);
    assert.deepEqual(ran, [test]);
    assert.deepEqual(entry.results, ['ok']);
    const queued = await plans(repo);
    const job = await t.services.jobs.get(queued.list[0].job);
    // Pinned to the leader, not to the node that did the work.
    assert.equal(job.nodeAffinity, repo.ctx.nodeId);
    assert.equal(job.baseRef, entry.candidate);
    assert.deepEqual(job.metadata.checks, [e2e]);
    await after(repo);
    const stored = await plans(repo);
    assert.equal(stored.list[0].left[0].end, 'held');
    assert.deepEqual(stored.wrong, []);
  });

  it(`marks the landing whose left-out check fails, and keeps that check (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { repo, broken } = await planned(t);
    broken.add('npm run e2e');
    const id = await submit(repo, 'a');
    const entry = await settled(repo, id);
    assert.equal(entry.state, 'landed', entry.reason);
    // A later commit that passes meanwhile says nothing about this one.
    const next = { run: 'next', sha: 'f'.repeat(40), at: repo.ctx.clock.now() };
    await passed(t, repo, e2e, { ...next, at: next.at + 1 });
    await processProject(repo.ctx, repo.p);
    const meanwhile = await plans(repo);
    assert.equal(meanwhile.list[0].left[0].end, undefined);
    await after(repo);
    const stored = await plans(repo);
    assert.equal(stored.list[0].left[0].end, 'wrong');
    assert.equal(stored.wrong[0].times, 1);
    const entries = await entriesOf(repo);
    assert.deepEqual(entries.get(id)?.plan?.wrong, ['e2e']);
    const told = await alerts(repo, 'checks.left-out');
    assert.equal(told.length, 1);
    const sha = entry.candidate.slice(0, 12);
    assert.ok(
      told[0].includes(`e2e failed on ${sha}, but ${sha} was thought`),
      told[0]
    );
    broken.clear();
    const later = await submit(repo, 'b');
    const second = await settled(repo, later);
    assert.deepEqual(second.plan.left, []);
    assert.match(second.plan.kept[0].why, /wrongly left out/);
    const ran = await ranOf(repo, second);
    assert.deepEqual(ran, [test, e2e]);
  });

  it(`repairs a check that fails after landing, and lands that unasked (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { repo, broken } = await planned(t);
    await repairsOn(t, repo);
    broken.add('npm run e2e');
    const id = await submit(repo, 'a');
    await settled(repo, id);
    const job = await afterButRepair(repo);
    const told = await alerts(repo, 'checks.left-out');
    assert.match(told[0], /was thought not to need it\. Vespiary will try/);
    assert.ok(job);

    // A pass of the same moment as the failure would not end the red.
    t.clock.advance(60_000);
    broken.clear();
    const start = await repo.run('rev-parse', 'main');
    await repo.work('fetch', '-q', 'origin');
    await repo.work('switch', '-qC', 'fix', start);
    await repo.commit('fix', { fix: 'fix\n' });
    const head = await repo.work('rev-parse', 'HEAD');
    const mergeBranch = `vespiary/${job.id}`;
    await repo.work(
      'push',
      '-q',
      'origin',
      `${head}:refs/heads/${mergeBranch}`
    );
    await repo.queue.complete(job.id, String(job.leaseToken), {
      resultSummary: 'Done',
      metadata: {
        mergeSource: digest(repo.source),
        committed: true,
        commit: head,
        baseCommit: start,
        pushed: true,
        mergeBranch,
      },
    });
    await repo.review({ id: job.id, head });
    const fix = await settled(repo, job.id);
    assert.equal(fix.state, 'landed', fix.reason);
    await after(repo);

    const stored = await plans(repo);
    assert.equal(stored.list[0].left[0].fix.end, 'landed');
    const byHand = await alerts(repo, 'Fix a failed check by hand');
    assert.deepEqual(byHand, []);
  });

  for (const [who, starts] of /** @type {const} */ ([
    ['the queue stopped itself', 1],
    ['a person paused it', 0],
  ])) {
    it(`repairs a left-out check where ${who} (${driver})`, async () => {
      await using t = await createTestServices({ driver });
      const { repo, broken } = await planned(t, undefined, {
        pauseOnRedBase: true,
      });
      await repairsOn(t, repo);
      broken.add('npm run e2e');
      const id = await submit(repo, 'a');
      // Landed, with what was left out still to run.
      await landedWhileRunning(repo, 'b');
      await settled(repo, id);
      const key = laneKey(repo.p, 'main');
      const lane = /** @type {any} */ (
        await t.services.kv.get('merge.queue', key)
      );
      await t.services.kv.set('merge.queue', key, {
        ...lane,
        paused: true,
        ...(starts && { stoppedItself: true }),
      });
      await repo.release();
      await afterButRepair(repo);

      const found = await t.store.all(
        "SELECT id FROM jobs WHERE created_by='ci-repair'"
      );
      assert.equal(found.length, starts);
      const [told] = await alerts(repo, 'checks.left-out');
      assert.match(told, /a person approves each landing, also of the repair/);
    });
  }

  it(`keeps what the list does not let go without a person, and fails it (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { repo, broken } = await planned(t, [
      /** @type {any} */ ({ name: 'e2e', command: e2e, skipAlone: false }),
    ]);
    broken.add('npm run e2e');
    const id = await submit(repo, 'a');
    const entry = await settled(repo, id);
    assert.equal(entry.state, 'failed');
    assert.deepEqual(entry.plan.left, []);
    assert.match(entry.plan.kept[0].why, /without a person/);
  });

  it(`leaves it to a person who is told, and to no later grant (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { repo } = await planned(
      t,
      [/** @type {any} */ ({ name: 'e2e', command: e2e, skipAlone: false })],
      { approvalMode: 'per-entry' }
    );
    const id = await submit(repo, 'a');
    const entry = await settled(repo, id, 'needs decision');
    const ran = await ranOf(repo, entry);
    assert.deepEqual(ran, [test]);
    assert.match(entry.needsLook, /a check was left out/);
    const request = await t.services.approvals.get(entry.decisionRef);
    assert.match(
      String(/** @type {any} */ (request.detail).context),
      /Not run before landing: e2e\./
    );
    const current = await t.services.projects.get(repo.p.id);
    repo.p = await t.services.projects.update(repo.p.id, {
      providerOverrides: {
        ...current.providerOverrides,
        land: {
          .../** @type {any} */ (current.providerOverrides.land),
          approvalMode: 'standing',
        },
      },
    });
    await activateGrant(repo);
    await settle(repo, async () => {
      const entries = await entriesOf(repo);
      return entries.get(id)?.state === 'landed';
    }).catch(() => {});
    const entries = await entriesOf(repo);
    const under = entries.get(id);
    // Built anew under the grant, so nothing was left out of it.
    const again = await ranOf(repo, under);
    assert.deepEqual(again, [test, e2e]);
  });

  for (const [what, more] of [
    ['has the command of another one as `whole`', { whole: test }],
    [
      'picks its tests, all of them by another one',
      { whole: test, selects: true },
    ],
  ]) {
    it(`lands nothing under a later grant where a dropped check ${what} (${driver})`, async () => {
      await using t = await createTestServices({ driver });
      const { repo } = await planned(
        t,
        [
          /** @type {any} */ ({
            name: 'e2e',
            command: e2e,
            skipAlone: false,
            .../** @type {object} */ (more),
          }),
        ],
        { approvalMode: 'per-entry' }
      );
      await seed(t, repo, e2e);
      const current = await t.services.projects.get(repo.p.id);
      repo.p = await t.services.projects.update(repo.p.id, {
        providerOverrides: {
          ...current.providerOverrides,
          land: {
            .../** @type {any} */ (current.providerOverrides.land),
            approvalMode: 'standing',
          },
        },
      });
      // Nobody can land it unseen while the plan is made.
      const id = await submit(repo, 'a');
      const entry = await settled(repo, id, 'needs decision');
      const ran = await ranOf(repo, entry);
      assert.deepEqual(ran, [test]);
      assert.match(entry.needsLook, /a check was left out/);

      await activateGrant(repo);
      // A grant that covers it would land it within these passes.
      for (let i = 0; i < 6; i++) {
        await processProject(repo.ctx, repo.p);
        await repo.serve();
      }
      const entries = await entriesOf(repo);
      assert.equal(entries.get(id)?.state, 'needs decision');
      assert.match(entries.get(id)?.needsLook ?? '', /a check was left out/);
    });
  }

  it(`runs the whole of a check that picks its own tests (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const changed = script('test:changed');
    const all = ['node', 'all.mjs'];
    const { repo } = await planned(t, [
      /** @type {any} */ ({
        name: 'picked',
        command: changed,
        run: 'always',
        selects: true,
        whole: all,
      }),
    ]);
    const id = await submit(repo, 'a');
    const entry = await settled(repo, id);
    assert.equal(entry.state, 'landed', entry.reason);
    const ran = await ranOf(repo, entry);
    assert.deepEqual(ran, [test, all]);
    // The command that runs all of a check is as protected as the check.
    const touched = await submit(repo, 'b', { files: { 'all.mjs': '1\n' } });
    const next = await settled(repo, touched, 'needs decision');
    assert.equal(next.protectedChange.path, 'all.mjs');
  });

  it(`lets a satellite's word land nothing that was shortened (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { repo } = await planned(t);
    await t.store.run("UPDATE nodes SET role='satellite' WHERE id='node'");
    const id = await submit(repo, 'a');
    const entry = await settled(repo, id, 'needs decision');
    assert.match(entry.needsLook, /a satellite ran/);
  });

  it(`asks a person where no command runs all of such a check (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { repo } = await planned(t, [
      /** @type {any} */ ({
        name: 'picked',
        command: script('test:changed'),
        run: 'always',
        selects: true,
      }),
    ]);
    const id = await submit(repo, 'a');
    const entry = await settled(repo, id, 'needs decision');
    assert.match(entry.needsLook, /picks its own tests/);
  });

  it(`runs every check for a batch (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { repo } = await planned(t, undefined, {
      batchSize: 4,
      batchWaitSeconds: 0,
    });
    const ids = await submitAll(repo, ['a', 'b', 'c', 'd']);
    await t.store.run("UPDATE jobs SET result_summary=? WHERE kind='review'", [
      report,
    ]);
    await settle(repo);
    const entries = await entriesOf(repo);
    for (const id of Object.values(ids)) {
      const entry = /** @type {any} */ (entries.get(id));
      assert.equal(entry.state, 'landed', entry.reason);
      assert.equal(entry.plan.followed, false);
      assert.deepEqual(entry.results, ['ok', 'ok']);
    }
  });

  it(`runs every check after two wrong choices, until the list changes (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { repo } = await planned(t);
    const lint = script('lint');
    const { checkHistory, projects } = t.services;
    for (const [entry, sha] of [
      ['x', 'a'.repeat(40)],
      ['y', 'b'.repeat(40)],
    ]) {
      await checkHistory.notePlan(repo.p.id, {
        entry,
        sha,
        branch: 'main',
        folder: 'elsewhere',
        left: [
          {
            name: 'lint',
            items: [localItem(lint)],
            run: lint,
            estimated: true,
            end: 'wrong',
          },
        ],
      });
    }
    const id = await submit(repo, 'a');
    const entry = await settled(repo, id);
    assert.equal(entry.state, 'landed', entry.reason);
    assert.equal(entry.plan.off, true);
    const ran = await ranOf(repo, entry);
    assert.deepEqual(ran, [test, e2e]);
    const told = await alerts(repo, 'checks.follow-off');
    assert.equal(told.length, 1);
    const current = await projects.get(repo.p.id);
    const list = /** @type {any} */ (current.providerOverrides.checkSteps);
    // As an owner on the dashboard writes it.
    repo.p = await projects.update(
      repo.p.id,
      {
        providerOverrides: {
          ...current.providerOverrides,
          checkSteps: { ...list, everything: ['nothing'] },
        },
      },
      { restartsPlans: true }
    );
    await activateGrant(repo);
    const second = await submit(repo, 'b');
    const next = await settled(repo, second);
    assert.equal(next.plan.followed, true, next.reason);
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
    const entry = await settled(repo, id);
    const { plan } = entry;
    // The queue runs no part of a check: `some` runs whole.
    const ran = await ranOf(repo, entry);
    assert.deepEqual(ran, [
      test,
      ...['met', 'dead', 'some', 'gone'].map(script),
    ]);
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

  it(`runs every check for a follow-up that lands with work its reviewer did not read (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { repo, broken } = await planned(t);
    broken.add('npm run e2e');
    const start = await targetOf(t.paths.home, repo.run);
    await repo.work('switch', '-qC', 'a', start);
    await repo.commit('a\n\nVespiary-Job: a', { a: 'a\n' });
    const first = await repo.submit(start);
    await repo.review(first);
    await repo.commit('b\n\nVespiary-Job: b', { b: 'b\n' });
    const second = await repo.submit(first.head, first.id);
    await repo.review(second);
    await t.store.run(
      "UPDATE jobs SET result_summary=? WHERE kind='review' AND parent_id=?",
      [report, second.id]
    );
    const entry = await settled(repo, second.id);
    assert.ok(entry.range, 'both commits land as one range');
    assert.deepEqual(entry.plan.left, []);
    assert.equal(entry.state, 'failed', entry.reason);
  });

  for (const [ends, told] of /** @type {const} */ ([
    ['fails', /picked failed on/],
    ['hangs', /ended without a result/],
  ])) {
    it(`counts no pass of a command that picks its tests where all of the check ${ends} (${driver})`, async () => {
      await using t = await createTestServices({ driver });
      const changed = script('test:changed');
      const all = ['node', 'all.mjs'];
      const { repo, broken } = await planned(
        t,
        [
          /** @type {any} */ ({
            name: 'picked',
            command: changed,
            run: 'after-landing',
            selects: true,
            whole: all,
          }),
        ],
        { approvalMode: 'per-entry' }
      );
      broken.add('node all.mjs');
      const id = await submit(repo, 'a');
      // A person approves a landing that did not run all of such a check.
      const asked = await settled(repo, id, 'needs decision');
      assert.equal(asked.plan.left.length, 1);
      await approve(repo, asked);
      await settle(repo);
      const entries = await entriesOf(repo);
      const entry = /** @type {any} */ (entries.get(id));
      assert.equal(entry.state, 'landed', entry.reason);
      // As the next check of this target, where it picks nothing.
      const on = { run: 'nothing', sha: entry.candidate };
      await passed(t, repo, changed, { ...on, at: repo.ctx.clock.now() + 1 });
      await processProject(repo.ctx, repo.p);
      const meanwhile = await plans(repo);
      assert.equal(meanwhile.list[0].left[0].end, undefined);
      if (ends === 'hangs') {
        repo.hooks.check = async () => undefined;
        repo.hooks.crash = 'The job ran out of time';
      }
      await after(repo);
      const alerted = await alerts(repo, 'checks.left-out');
      assert.equal(alerted.length, 1);
      assert.match(alerted[0], told);
    });
  }

  it(`runs after landing what a restart left unnoted (${driver})`, async t2 => {
    await using t = await createTestServices({ driver });
    const { repo } = await planned(t);
    const { checkHistory } = t.services;
    const note = t2.mock.method(
      checkHistory,
      'planLanded',
      async () => {
        throw new Error('The daemon stopped');
      },
      { times: 1 }
    );
    const id = await submit(repo, 'a');
    const entry = await settled(repo, id);
    assert.equal(entry.state, 'landed', entry.reason);
    assert.equal(note.mock.callCount(), 1);
    const stored = await plans(repo);
    assert.ok(stored.list[0].landedAt);
    const job = await t.services.jobs.get(stored.list[0].job);
    assert.equal(job.baseRef, entry.candidate);
  });

  it(`runs what was left out on a node that can take it, not only the leader (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { repo } = await planned(t);
    await t.store.run(`UPDATE nodes SET labels='["build"]' WHERE id='node'`);
    repo.hooks.labels = { node: ['build'] };
    // The lab's author takes no labelled job, so it works first.
    const id = await submit(repo, 'a');
    repo.p = await t.services.projects.update(repo.p.id, {
      labels: ['build'],
    });
    await activateGrant(repo);
    const entry = await settled(repo, id);
    assert.equal(entry.state, 'landed', entry.reason);
    assert.equal(entry.plan.left.length, 1);
    const stored = await plans(repo);
    const job = await t.services.jobs.get(stored.list[0].job);
    assert.equal(job.nodeAffinity, 'node');
  });

  it(`leaves nothing out where no node could run it afterwards (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { repo } = await planned(t);
    await t.store.run('UPDATE nodes SET capacity=0');
    const id = await submit(repo, 'a');
    const entry = await settled(repo, id);
    assert.equal(entry.state, 'landed', entry.reason);
    assert.deepEqual(entry.plan.left, []);
    assert.equal(entry.plan.kept[0].why, 'no node could run it afterwards');
  });

  it(`tells once when a run after landing waits for days (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { repo } = await planned(t);
    const id = await submit(repo, 'a');
    const entry = await settled(repo, id);
    assert.equal(entry.state, 'landed', entry.reason);
    let told = await alerts(repo, 'checks.left-out');
    assert.deepEqual(told, []);
    t.clock.advance(4 * DAY_MS);
    await processProject(repo.ctx, repo.p);
    await processProject(repo.ctx, repo.p);
    told = await alerts(repo, 'checks.left-out');
    assert.equal(told.length, 1);
    assert.match(told[0], /e2e has not run since .* landed/);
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
