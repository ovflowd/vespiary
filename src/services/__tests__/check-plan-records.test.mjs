import assert from 'node:assert/strict';
import { it } from 'node:test';

import { countChecks } from '#src/git/queue/check-jobs.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { tallyOf } from '../check-plan-records.mjs';
import { localItem } from '../check-results.mjs';
import { rowsOf, saveResults } from '../check-rows.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Recorded } from '../check-plan-records.mjs' */

const e2e = ['npm', 'run', 'e2e'];
const lint = ['npm', 'run', 'lint'];
const sha = (/** @type {number} */ i) => String(i).padStart(40, '0');

/** @param {string[]} command - Check
 * @param {string} [ci] - GitHub's name of it
 * @returns {Recorded} It, left out */
const item = (command, ci) => ({
  name: command[2],
  items: [localItem(command)],
  run: command,
  estimated: true,
  ...(ci && { ci }),
});

/** @param {'sqlite'|'postgres'} driver - Database
 * @returns {Promise<{t:TestServices,p:string} & AsyncDisposable>} A project */
async function setup(driver) {
  const t = await createTestServices({ driver });
  const project = await t.services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://github.com/acme/demo.git',
  });
  return {
    t,
    p: project.id,
    [Symbol.asyncDispose]: () => t[Symbol.asyncDispose](),
  };
}

/** @param {TestServices} t - Scratch home
 * @param {string} project - Project id
 * @param {{commit:number,result:'passed'|'failed',node?:string,github?:string,command?:string[]}} one - A result on a commit */
async function result(
  t,
  project,
  { commit, result: value, node = '', github, command = e2e }
) {
  t.clock.advance(10);
  const source = {
    project,
    run: `${commit}.${github ?? node}.${command[2]}`,
    job: null,
    node,
    sha: sha(commit),
    branch: 'main',
    event: '',
    landed: true,
    at: t.clock.now(),
  };
  const step = {
    item: localItem(github ? [github] : command),
    kind: /** @type {'local'|'github'} */ (github ? 'github' : 'local'),
    name: github ?? command.join(' '),
    result: value,
    durationMs: 300_000,
    failures: null,
    tests: [],
  };
  await saveResults(t, rowsOf(source, [step]));
}

/** @param {TestServices} t - Scratch home
 * @param {string} project - Project id
 * @param {number} commit - Candidate of work of the same number
 * @param {ReturnType<typeof item>[]} [left] - What it left out
 * @returns {Promise<void>} Once it is noted */
const note = (t, project, commit, left = [item(e2e)]) =>
  t.services.checkHistory.notePlan(project, {
    entry: `w${commit}`,
    sha: sha(commit),
    branch: 'main',
    folder: '',
    left,
  });

/** @param {TestServices} t - Scratch home
 * @param {string} project - Project id
 * @param {number[]} commits - That landed
 * @returns {Promise<void>} Once they are marked */
const land = (t, project, commits) => {
  // After every result so far.
  t.clock.advance(10);
  return t.services.checkHistory.planLanded(project, 'main', {
    commits: commits.map(sha),
    ran: {},
  });
};

const settle = (/** @type {TestServices} */ t, /** @type {string} */ project) =>
  t.services.checkHistory.settlePlans(project, 'main');

/** @param {TestServices} t - Scratch home
 * @param {string} project - Project id
 * @param {number} commit - Of a plan
 * @param {boolean} done - Whether its later check was read
 * @returns {Promise<void>} Once that is stored */
const ran = (t, project, commit, done) =>
  t.services.checkHistory.planRan(
    project,
    { entry: `w${commit}`, sha: sha(commit) },
    { job: `j${commit}`, done }
  );

/** @param {TestServices} t - Scratch home
 * @param {string} project - Project id
 * @returns {Promise<any>} The stored plans */
const plans = (t, project) => t.services.kv.get('checks.plans', project);

/** @param {TestServices} t - Scratch home
 * @param {string} project - Project id
 * @returns {Promise<(string|undefined)[]>} The end of each plan's first check */
const ends = async (t, project) => {
  const { list } = await plans(t, project);
  return list.map((/** @type {any} */ record) => record.left[0].end);
};

for (const driver of DRIVERS) {
  it(`holds a choice only by a result on its own commit (${driver})`, async () => {
    await using project = await setup(driver);
    const { t, p } = project;
    await note(t, p, 1);
    await land(t, p, [1]);
    await ran(t, p, 1, false);
    await result(t, p, { commit: 2, result: 'passed' });
    const waiting = await settle(t, p);
    assert.equal(waiting.read.length, 1);
    let now = await ends(t, p);
    assert.deepEqual(now, [undefined]);
    await result(t, p, { commit: 1, result: 'failed' });
    const out = await settle(t, p);
    assert.deepEqual(out.wrong[0].unseen, [
      { name: 'e2e', red: sha(1), fix: true },
    ]);
    now = await ends(t, p);
    assert.deepEqual(now, ['wrong']);
  });

  it(`reads the later check also once GitHub closed the plan (${driver})`, async () => {
    await using project = await setup(driver);
    const { t, p } = project;
    await note(t, p, 1, [item(e2e, 'e2e')]);
    await land(t, p, [1]);
    await ran(t, p, 1, false);
    await result(t, p, { commit: 1, result: 'passed', github: 'CI / e2e' });
    await settle(t, p);
    const now = await ends(t, p);
    assert.deepEqual(now, ['held']);
    const out = await settle(t, p);
    assert.equal(out.read.length, 1);
  });

  it(`marks only a landing without a result of its own (${driver})`, async () => {
    await using project = await setup(driver);
    const { t, p } = project;
    for (const commit of [1, 2]) {
      await note(t, p, commit);
      await land(t, p, [commit]);
    }
    await result(t, p, { commit: 1, result: 'passed' });
    await result(t, p, { commit: 2, result: 'failed' });
    const out = await settle(t, p);
    const now = await ends(t, p);
    assert.deepEqual(now, ['held', 'wrong']);
    assert.deepEqual(
      out.wrong.map(one => [one.sha, one.unseen[0].red]),
      [[sha(2), sha(2)]]
    );
  });

  it(`blames a later failure only if nothing passed in between (${driver})`, async () => {
    await using project = await setup(driver);
    const { t, p } = project;
    // Its later check ended without a result, the other one is still to come.
    for (const [commit, done] of /** @type {const} */ ([
      [1, true],
      [2, false],
    ])) {
      await note(t, p, commit);
      await land(t, p, [commit]);
      await ran(t, p, commit, done);
    }
    await result(t, p, { commit: 3, result: 'passed' });
    await result(t, p, { commit: 4, result: 'failed' });
    await settle(t, p);
    let now = await ends(t, p);
    assert.deepEqual(now, [undefined, undefined]);
    // The later pass is all the first one gets, so it stops waiting.
    t.clock.advance(4 * 24 * 3_600_000);
    await settle(t, p);
    now = await ends(t, p);
    assert.deepEqual(now, ['unknown', undefined]);
    // Green again, so the next failure is new.
    await result(t, p, { commit: 41, result: 'passed' });
    await note(t, p, 5);
    await land(t, p, [5]);
    await ran(t, p, 5, true);
    await result(t, p, { commit: 6, result: 'failed' });
    const out = await settle(t, p);
    assert.deepEqual(out.wrong[0].unseen, [
      { name: 'e2e', red: sha(6), fix: true },
    ]);
    assert.equal(out.wrong[0].sha, sha(5));
  });

  it(`keeps what was measured when many candidates never land (${driver})`, async () => {
    await using project = await setup(driver);
    const { t, p } = project;
    const list = Array.from({ length: 200 }, (_, i) => ({
      entry: `dead${i}`,
      sha: sha(1000 + i),
      at: t.clock.now(),
      branch: 'main',
      folder: '',
      left: [item(e2e)],
    }));
    await t.services.kv.set('checks.plans', p, { list, wrong: [] });
    for (const commit of [1, 2]) {
      await note(t, p, commit);
      await land(t, p, [commit]);
      const value = commit === 1 ? 'passed' : 'failed';
      await result(t, p, { commit, result: value });
      await settle(t, p);
    }
    const stored = await plans(t, p);
    assert.deepEqual(tallyOf(stored.list), { held: 1, tried: 2 });
    // 99 dead ones beside the new one, and the two that landed.
    assert.equal(stored.list.length, 101);
  });

  it(`keeps a wrong choice when its candidate is planned again (${driver})`, async () => {
    await using project = await setup(driver);
    const { t, p } = project;
    await note(t, p, 1, [item(e2e), item(lint)]);
    const state = await plans(t, p);
    state.list[0].left[0].end = 'wrong';
    await t.services.kv.set('checks.plans', p, state);
    await note(t, p, 1, [item(lint)]);
    await land(t, p, [1]);
    await result(t, p, { commit: 1, result: 'passed', command: lint });
    await settle(t, p);
    const stored = await plans(t, p);
    assert.deepEqual(tallyOf(stored.list), { held: 0, tried: 1 });
  });

  it(`never counts a satellite's runs, also once it is removed (${driver})`, async () => {
    await using project = await setup(driver);
    const { t, p } = project;
    await t.store.run(
      "INSERT INTO nodes(id,name,role,version,started_at,last_seen_at) VALUES('sat','sat','satellite','0.3.0',1,1)"
    );
    for (let commit = 0; commit < 12; commit++) {
      await result(t, p, { commit, result: 'passed', node: 'sat' });
    }
    const about = {
      steps: [{ name: 'e2e', command: e2e, when: [], tests: [] }],
      folder: '',
    };
    const runs = async () => {
      const { facts } = await t.services.checkHistory.planFacts(
        p,
        /** @type {any} */ (about)
      );
      return facts[0].runs;
    };
    let counted = await runs();
    assert.equal(counted, 0);
    await t.store.run("DELETE FROM nodes WHERE id='sat'");
    counted = await runs();
    assert.equal(counted, 0);
    await note(t, p, 20);
    await land(t, p, [20]);
    await result(t, p, { commit: 20, result: 'passed', node: 'sat' });
    await settle(t, p);
    let now = await ends(t, p);
    assert.deepEqual(now, [undefined]);
    // Nor does it keep a later failure away from that landing.
    await ran(t, p, 20, true);
    await result(t, p, { commit: 21, result: 'failed' });
    await settle(t, p);
    now = await ends(t, p);
    assert.deepEqual(now, ['wrong']);
  });

  it(`takes only all of a check that picks its own tests for a pass of it (${driver})`, async () => {
    await using project = await setup(driver);
    const { t, p } = project;
    const step = {
      name: 'e2e',
      command: e2e,
      whole: lint,
      selects: true,
      when: [],
      tests: [],
    };
    const facts = async () => {
      const about = { steps: [step], folder: '' };
      const found = await t.services.checkHistory.planFacts(
        p,
        /** @type {any} */ (about)
      );
      return found.facts[0];
    };
    for (let commit = 0; commit < 3; commit++) {
      await result(t, p, { commit, result: 'passed', command: lint });
    }
    await t.store.run("UPDATE check_history SET result='unclear' WHERE sha=?", [
      sha(2),
    ]);
    await result(t, p, { commit: 3, result: 'passed' });
    let now = await facts();
    assert.equal(now.unclear, true);
    assert.equal(now.runs, 2);
    // A failure of either command is a result.
    await result(t, p, { commit: 4, result: 'failed' });
    now = await facts();
    assert.deepEqual([now.runs, now.failed], [3, 1]);
    // Nor does a run of the picking command on the landing note it as run.
    await note(t, p, 5, [
      { ...item(e2e), items: [localItem(e2e), localItem(lint)], run: lint },
    ]);
    await t.services.checkHistory.planLanded(p, 'main', {
      commits: [sha(5)],
      ran: { [localItem(e2e)]: [sha(5)] },
    });
    const stored = await plans(t, p);
    assert.equal(stored.list[0].left[0].on, undefined);
  });

  it(`is red from a failure until a pass that says enough (${driver})`, async () => {
    await using project = await setup(driver);
    const { t, p } = project;
    await t.store.run(
      "INSERT INTO nodes(id,name,role,version,started_at,last_seen_at) VALUES('sat','sat','satellite','0.3.0',1,1)"
    );
    // Its own command picks tests, `lint` stands for all of them.
    const step = {
      name: 'e2e',
      command: e2e,
      whole: lint,
      selects: true,
      ci: 'e2e',
      when: [],
      tests: [],
    };
    const red = async (branch = 'main') => {
      const about = { steps: [step], folder: '', branch };
      const { facts } = await t.services.checkHistory.planFacts(
        p,
        /** @type {any} */ (about)
      );
      return facts[0].red;
    };
    let commit = 0;
    /** @type {(one:Omit<Parameters<typeof result>[2],'commit'>)=>Promise<boolean|undefined>} */
    const then = async one => {
      await result(t, p, { ...one, commit: ++commit });
      return red();
    };
    let now = await then({ result: 'passed', command: lint });
    assert.equal(now, false);
    now = await then({ result: 'failed', node: 'sat' });
    assert.equal(now, true);
    const elsewhere = await red('release');
    assert.equal(elsewhere, false);
    now = await then({ result: 'passed' });
    assert.equal(now, true);
    now = await then({ result: 'passed', command: lint, node: 'sat' });
    assert.equal(now, true);
    now = await then({ result: 'passed', command: lint });
    assert.equal(now, false);
    now = await then({ result: 'failed', github: 'CI / e2e' });
    assert.equal(now, true);
    now = await then({ result: 'passed', command: lint });
    assert.equal(now, true);
    now = await then({ result: 'passed', github: 'CI / e2e' });
    assert.equal(now, false);
  });

  it(`takes as run only what ran to its end on a landed commit (${driver})`, async () => {
    await using project = await setup(driver);
    const { t, p } = project;
    // Two members of a batch, which is checked on its last commit.
    for (const commit of [1, 2]) {
      await note(t, p, commit, [item(e2e), item(lint)]);
    }
    const job = (
      /** @type {string} */ state,
      /** @type {number} */ commit,
      /** @type {string[]} */ command
    ) => ({ state, baseRef: sha(commit), metadata: { checks: [command] } });
    const jobs = {
      target: job('succeeded', 0, lint),
      stopped: job('cancelled', 1, lint),
      tip: job('succeeded', 2, e2e),
    };
    const services = {
      checkHistory: t.services.checkHistory,
      jobs: {
        get: async (/** @type {keyof typeof jobs} */ id) => jobs[id],
      },
    };
    await countChecks(
      /** @type {any} */ ({
        services,
        log: { warn: (/** @type {any} */ data) => assert.fail(data.err) },
      }),
      { project: p, base: 'main' },
      [sha(1), sha(2)],
      Object.keys(jobs)
    );
    const stored = await plans(t, p);
    assert.deepEqual(
      stored.list.map((/** @type {any} */ record) =>
        record.left.map((/** @type {any} */ one) => one.on)
      ),
      [
        [sha(2), undefined],
        [sha(2), undefined],
      ]
    );
    await result(t, p, { commit: 2, result: 'passed' });
    const out = await settle(t, p);
    const now = await ends(t, p);
    assert.deepEqual(now, ['held', 'held']);
    assert.deepEqual(
      out.run.map(record => record.left.map(one => one.name)),
      [['lint'], ['lint']]
    );
  });
}
