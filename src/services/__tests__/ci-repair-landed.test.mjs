import assert from 'node:assert/strict';
import { it } from 'node:test';

import { DAY_MS } from '#core/constants.mjs';
import { VERSION } from '#core/version.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { checkChoices } from '../check-choices.mjs';
import { localItem } from '../check-results.mjs';
import { rowsOf, saveResults } from '../check-rows.mjs';
import { LANDED, LIMITS } from '../ci-repair-limits.mjs';

/** @import { TestServices } from '#test/types.d.ts' */

const e2e = ['npm', 'run', 'e2e'];
const lint = ['npm', 'run', 'lint'];
const main = 'refs/heads/main';
const sha = (/** @type {number} */ i) => String(i).padStart(40, '0');

/** @param {'sqlite'|'postgres'} driver - Database
 * @returns {Promise<{t:TestServices,p:string} & AsyncDisposable>} A project
 * with a merge queue and CI repairs on */
async function setup(driver) {
  const t = await createTestServices({ driver });
  const { projects } = t.services;
  const project = await projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://github.com/acme/demo.git',
    providerOverrides: { mergeQueue: { enabled: true, checks: [e2e, lint] } },
  });
  await projects.update(project.id, {
    providerOverrides: {
      ...project.providerOverrides,
      ciRepair: { enabled: true },
    },
  });
  for (const [id, role] of [
    ['lead', 'member'],
    ['away', 'satellite'],
  ]) {
    await t.store.run(
      'INSERT INTO nodes(id,name,role,version,started_at,last_seen_at) VALUES(?,?,?,?,1,1)',
      [id, id, role, VERSION]
    );
  }
  return {
    t,
    p: project.id,
    [Symbol.asyncDispose]: () => t[Symbol.asyncDispose](),
  };
}

/** @param {TestServices} t - Scratch home
 * @param {string} project - Project id
 * @param {{commit:number,result:'passed'|'failed',node?:string,command?:string[]}} one - A result on the branch */
async function result(
  t,
  project,
  { commit, result: value, node = 'lead', command = e2e }
) {
  t.clock.advance(10);
  const source = {
    project,
    run: `${commit}.${node}.${command[2]}.${t.clock.now()}`,
    job: null,
    node,
    sha: sha(commit),
    branch: main,
    event: '',
    landed: true,
    at: t.clock.now(),
  };
  const step = {
    item: localItem(command),
    kind: /** @type {const} */ ('local'),
    name: command.join(' '),
    result: value,
    durationMs: 1000,
    failures: null,
    tests: [],
  };
  await saveResults(t, rowsOf(source, [step]));
}

/** @param {TestServices} t - Scratch home
 * @param {string} project - Project id
 * @param {number} commit - Its number
 * @param {{node?:string,ci?:string,commands?:string[][],metadata?:Record<string,unknown>,trial?:boolean}} [more]
 * @returns {Promise<string>} The work */
async function land(t, project, commit, more = {}) {
  const { ci, commands = [e2e], metadata, trial } = more;
  const { checkHistory, queue } = t.services;
  const work = await queue.enqueue(
    { project, title: 'Work', prompt: 'Work', metadata },
    { by: metadata ? 'ci-repair' : 'cli' }
  );
  await queue.cancel(work.id, { by: 'cli' });
  await checkHistory.notePlan(project, {
    entry: work.id,
    sha: sha(commit),
    branch: main,
    folder: '',
    left: commands.map(command => ({
      name: command[2],
      items: [localItem(command)],
      run: command,
      estimated: true,
      ...(ci && { ci }),
      ...(trial && { trial }),
    })),
  });
  t.clock.advance(10);
  await checkHistory.planLanded(project, main, {
    commits: [sha(commit)],
    ran: {},
  });
  return work.id;
}

/** Work that landed without these checks, which then failed on its commit.
 * @param {TestServices} t - Scratch home
 * @param {string} project - Project id
 * @param {number} commit - Its number
 * @param {Parameters<typeof land>[3] & {node?:string}} [more]
 * @returns {Promise<string>} The work */
async function broke(t, project, commit, more = {}) {
  const { node, commands = [e2e] } = more;
  const { checkHistory } = t.services;
  const id = await land(t, project, commit, more);
  for (const command of commands) {
    await result(t, project, { commit, result: 'failed', node, command });
  }
  await checkHistory.settlePlans(project, main);
  return id;
}

/** @param {TestServices} t - Scratch home
 * @returns {Promise<{id:string,state:string,metadata:any,mode:string}[]>} The
 * jobs of repairs of left-out checks */
async function repairs(t) {
  const rows = await t.store.all(
    "SELECT id,state,mode,CAST(metadata AS TEXT) AS metadata FROM jobs WHERE created_by='ci-repair' AND state<>'cancelled' OR (metadata ->> 'ciRepair') LIKE 'landed:%' ORDER BY created_at,id"
  );
  return rows
    .map(row => ({
      id: String(row.id),
      state: String(row.state),
      mode: String(row.mode),
      metadata: JSON.parse(String(row.metadata)),
    }))
    .filter(job => String(job.metadata.ciRepair).startsWith(LANDED));
}

/** @param {TestServices} t - Scratch home
 * @returns {Promise<string[]>} Alerts that ask a person */
async function asked(t) {
  const rows = await t.store.all(
    "SELECT CAST(data AS TEXT) AS data FROM events WHERE type='alert'"
  );
  return rows
    .map(row => JSON.parse(String(row.data)))
    .filter(data => data.alertTitle === 'Fix a failed check by hand')
    .map(data => data.text);
}

/** @param {TestServices} t - Scratch home
 * @param {string} p - Project
 * @returns {Promise<unknown>} One look at what waits for a repair */
const pass = (t, p) => t.services.ci.repairLanded(p, main);

/** @param {TestServices} t - Scratch home
 * @param {string} p - Project
 * @param {boolean} enabled - The switch */
async function turn(t, p, enabled) {
  const { projects } = t.services;
  const { providerOverrides } = await projects.get(p);
  await projects.update(p, {
    providerOverrides: { ...providerOverrides, ciRepair: { enabled } },
  });
}

/** The runs that were still to come are over, without a result.
 * @param {TestServices} t - Scratch home
 * @param {string} p - Project
 * @param {number[]} [commits] - Only of these */
async function over(t, p, commits) {
  const plans = /** @type {any} */ (await t.services.kv.get('checks.plans', p));
  for (const record of plans.list) {
    record.done ||= !commits || commits.map(sha).includes(record.sha);
  }
  await t.services.kv.set('checks.plans', p, plans);
}

for (const driver of DRIVERS) {
  const own = { metadata: { ciRepair: 'r', ciRepairWork: true } };
  for (const [order, one, two] of /** @type {const} */ ([
    ['a person first', {}, own],
    ['the repair first', own, {}],
  ])) {
    it(`starts none if one blamed landing was a repair, ${order} (${driver})`, async () => {
      await using s = await setup(driver);
      const { t, p } = s;
      await land(t, p, 1, one);
      await land(t, p, 2, two);
      await over(t, p);
      await result(t, p, { commit: 3, result: 'failed' });
      await t.services.checkHistory.settlePlans(p, main);

      await pass(t, p);
      await pass(t, p);

      const jobs = await repairs(t);
      assert.deepEqual(jobs, []);
      const told = await asked(t);
      assert.equal(told.length, 1, told.join('\n'));
      assert.match(told[0], /was a repair/);
    });
  }

  it(`takes a job back if a repair is blamed only later (${driver})`, async () => {
    await using s = await setup(driver);
    const { t, p } = s;
    await land(t, p, 1, { commands: [e2e, lint] });
    await land(t, p, 2, own);
    await over(t, p, [1]);
    await result(t, p, { commit: 3, result: 'failed' });
    await result(t, p, { commit: 3, result: 'failed', command: lint });
    await t.services.checkHistory.settlePlans(p, main);
    await pass(t, p);
    await over(t, p);
    await t.services.checkHistory.settlePlans(p, main);

    await pass(t, p);
    await pass(t, p);

    const [first, second, ...more] = await repairs(t);
    assert.deepEqual(more, []);
    assert.deepEqual([first.state, second.state], ['cancelled', 'queued']);
    const { prompt } = await t.services.jobs.get(second.id);
    assert.match(prompt, /"lint"/);
    assert.doesNotMatch(prompt, /"e2e"/);
    const told = await asked(t);
    assert.equal(told.length, 1, told.join('\n'));
    assert.match(told[0], /^e2e failed.*was a repair/);
  });

  for (const commit of [2, 3]) {
    it(`repairs what a satellite saw before the leader did, on commit ${commit} (${driver})`, async () => {
      await using s = await setup(driver);
      const { t, p } = s;
      await land(t, p, 1);
      await over(t, p);
      await result(t, p, { commit: 2, result: 'failed', node: 'away' });
      await result(t, p, { commit, result: 'failed' });
      await t.services.checkHistory.settlePlans(p, main);

      await pass(t, p);

      const [job] = await repairs(t);
      const { prompt } = await t.services.jobs.get(job.id);
      assert.ok(prompt.includes(sha(commit).slice(0, 12)), prompt);
    });
  }

  it(`takes no satellite's red past a pass of the leader (${driver})`, async () => {
    await using s = await setup(driver);
    const { t, p } = s;
    await land(t, p, 1);
    await over(t, p);
    await result(t, p, { commit: 2, result: 'failed', node: 'away' });
    await result(t, p, { commit: 3, result: 'passed' });
    await result(t, p, { commit: 4, result: 'failed' });
    await t.services.checkHistory.settlePlans(p, main);

    await pass(t, p);

    const jobs = await repairs(t);
    assert.deepEqual(jobs, []);
  });

  for (const how of /** @type {const} */ (['ends', 'stays'])) {
    it(`keeps a new red out of an older job that ${how} (${driver})`, async () => {
      await using s = await setup(driver);
      const { t, p } = s;
      await broke(t, p, 1);
      await pass(t, p);
      const [{ id }] = await repairs(t);
      await t.store.run(
        "UPDATE jobs SET state='running',started_at=1 WHERE id=?",
        [id]
      );
      await result(t, p, { commit: 2, result: 'passed' });
      t.clock.advance(5 * DAY_MS);
      await broke(t, p, 3);
      await pass(t, p);
      const during = await repairs(t);
      assert.equal(during.length, 1);
      const project = await t.services.projects.get(p);
      const { wrongs } = await checkChoices(t.services, project);
      assert.equal(wrongs.filter(one => one.repair === 'running').length, 1);

      if (how === 'ends') {
        await t.store.run("UPDATE jobs SET state='cancelled' WHERE id=?", [id]);
        await pass(t, p);
        const after = await repairs(t);
        assert.equal(after.length, 2);
      } else {
        t.clock.advance(3 * DAY_MS);
        await pass(t, p);
        const told = await asked(t);
        assert.equal(told.length, 1, told.join('\n'));
        assert.match(told[0], /waited three days/);
      }
    });
  }
}

for (const driver of DRIVERS) {
  it(`starts one job for all checks and landings that a red blames (${driver})`, async () => {
    await using s = await setup(driver);
    const { t, p } = s;
    // Two landings, then one red run that both are blamed for.
    await land(t, p, 1, { commands: [e2e, lint] });
    await land(t, p, 2);
    const plans = /** @type {any} */ (
      await t.services.kv.get('checks.plans', p)
    );
    for (const record of plans.list) {
      record.done = true;
    }
    await t.services.kv.set('checks.plans', p, plans);
    await result(t, p, { commit: 3, result: 'failed' });
    await result(t, p, { commit: 3, result: 'failed', command: lint });
    await t.services.checkHistory.settlePlans(p, main);

    await Promise.all([pass(t, p), pass(t, p)]);
    await pass(t, p);

    const [job, ...others] = await repairs(t);
    assert.deepEqual(others, []);
    assert.equal(job.mode, 'rw');
    assert.equal(job.metadata.ciRepairWork, true);
    assert.equal(job.metadata.ciBranch, main);
    const { prompt, baseRef, priority } = await t.services.jobs.get(job.id);
    assert.deepEqual([baseRef, priority], [main, 100]);
    assert.match(prompt, /"npm",\s+"run",\s+"e2e"[^]*"lint"/);
    const project = await t.services.projects.get(p);
    const { wrongs } = await checkChoices(t.services, project);
    assert.deepEqual(
      wrongs.map(one => `${one.check} ${one.repair} ${one.landed}`).toSorted(),
      ['e2e running true', 'e2e running true', 'lint running true']
    );
    const byHand = await asked(t);
    assert.deepEqual(byHand, []);
  });

  it(`starts none where the alert is all there is (${driver})`, async () => {
    await using s = await setup(driver);
    const { t, p } = s;

    // GitHub repairs what it runs, and a satellite's word starts no write.
    await broke(t, p, 1, { ci: 'e2e' });
    await broke(t, p, 2, { node: 'away' });
    await pass(t, p);
    const started = await repairs(t);
    assert.deepEqual(started, []);

    // Green again by the time a job would start.
    await broke(t, p, 3, { commands: [lint] });
    await result(t, p, { commit: 4, result: 'passed', command: lint });
    await pass(t, p);
    const started2 = await repairs(t);
    assert.deepEqual(started2, []);

    await turn(t, p, false);
    await broke(t, p, 5);
    await pass(t, p);
    await turn(t, p, true);
    await pass(t, p);
    const started3 = await repairs(t);
    assert.deepEqual(started3, []);
    const byHand = await asked(t);
    assert.deepEqual(byHand, []);
  });

  it(`lists no failed trial as a wrong choice, and repairs none (${driver})`, async () => {
    await using s = await setup(driver);
    const { t, p } = s;

    // Nothing says that it ran for the landing, which is when a repair starts.
    await broke(t, p, 1, { trial: true });
    await pass(t, p);

    const plans = /** @type {any} */ (
      await t.services.kv.get('checks.plans', p)
    );
    const [{ left }] = plans.list;
    assert.deepEqual([left[0].end, left[0].fix], ['wrong', undefined]);
    const project = await t.services.projects.get(p);
    const { wrongs, steps, record } = await checkChoices(t.services, project);
    assert.deepEqual(wrongs, []);
    assert.deepEqual(
      steps.map(step => step.wrong),
      [0, 0]
    );
    assert.deepEqual(record, { held: 0, tried: 0 });
    const jobs = await repairs(t);
    assert.deepEqual(jobs, []);
    const byHand = await asked(t);
    assert.deepEqual(byHand, []);
  });

  it(`waits while a person paused, and three days at most (${driver})`, async () => {
    await using s = await setup(driver);
    const { t, p } = s;
    const swarm = await t.services.settings.get('swarm');
    const paused = (/** @type {boolean} */ on) =>
      t.services.settings.update('swarm', {
        ...swarm,
        review: { ...swarm.review, paused: on },
      });
    await paused(true);
    await broke(t, p, 1);
    await pass(t, p);
    const started4 = await repairs(t);
    assert.deepEqual(started4, []);
    const byHand = await asked(t);
    assert.deepEqual(byHand, []);

    t.clock.advance(3 * DAY_MS);
    await pass(t, p);
    await paused(false);
    await pass(t, p);

    const started5 = await repairs(t);
    assert.deepEqual(started5, []);
    const told = await asked(t);
    assert.equal(told.length, 1);
    assert.match(told[0], /waited three days/);
  });

  it(`waits behind the repair of a red step (${driver})`, async () => {
    await using s = await setup(driver);
    const { t, p } = s;
    await t.store.run(
      `INSERT INTO ci_repair_steps(id,repair,project_id,branch,workflow_id,job,run_id,attempt,opened_at)
      VALUES('s','r',?,?,1,'build',1,1,1)`,
      [p, main]
    );
    await broke(t, p, 1);
    await pass(t, p);
    const started6 = await repairs(t);
    assert.deepEqual(started6, []);

    await t.store.run('UPDATE ci_repair_steps SET closed_at=1');
    await pass(t, p);

    const jobs = await repairs(t);
    assert.equal(jobs.length, 1);
  });

  it(`repairs no repair, and no check a fourth time in a week (${driver})`, async () => {
    await using s = await setup(driver);
    const { t, p } = s;
    await broke(t, p, 1, { metadata: { ciRepair: 'r', ciRepairWork: true } });
    await pass(t, p);
    await pass(t, p);
    const own = await repairs(t);
    assert.deepEqual(own, []);
    const first = await asked(t);
    assert.equal(first.length, 1);
    assert.match(first[0], /was a repair/);

    for (let round = 0; round <= LIMITS.week; round++) {
      const commit = 10 + round * 10;
      await result(t, p, { commit: commit - 1, result: 'passed' });
      await broke(t, p, commit);
      await pass(t, p);
      const all = await repairs(t);
      const job = all.find(one => one.state === 'queued');
      if (round === LIMITS.week) {
        assert.equal(job, undefined);
        break;
      }
      assert.ok(job, `round ${round}`);
      await t.services.queue.cancel(job.id, { by: 'cli' });
      // It ended without landing.
      await pass(t, p);
    }

    const told = await asked(t);
    assert.equal(told.filter(text => /without landing/.test(text)).length, 3);
    assert.match(String(told.at(-1)), /3 times in a week/);
  });

  it(`stops at the jobs a day of the project (${driver})`, async () => {
    await using s = await setup(driver);
    const { t, p } = s;
    for (let i = 0; i < LIMITS.day - 1; i++) {
      await t.services.queue.enqueue(
        { project: p, title: 'x', prompt: 'x', metadata: { ciRepair: 'r' } },
        { by: 'ci-repair' }
      );
    }
    await broke(t, p, 1);
    await t.store.run("UPDATE jobs SET state='cancelled' WHERE state='queued'");

    await pass(t, p);

    const started7 = await repairs(t);
    assert.deepEqual(started7, []);
    const [told] = await asked(t);
    assert.match(told, /used up their jobs/);
  });

  for (const [how, says, end] of /** @type {const} */ ([
    ['fails', /without landing/, 'failed'],
    ['changes nothing', /without landing/, 'empty'],
    ['never starts', /did not start within three days/, 'late'],
    ['stays parked', /did not start within three days/, 'parked'],
    ['lands and stays red', /landed, and it still fails/, 'landed'],
  ])) {
    it(`asks a person once when the repair ${how} (${driver})`, async () => {
      await using s = await setup(driver);
      const { t, p } = s;
      await broke(t, p, 1);
      await pass(t, p);
      const [{ id }] = await repairs(t);
      if (end === 'parked') {
        await t.store.run("UPDATE jobs SET state='parked' WHERE id=?", [id]);
      }
      if (end === 'late' || end === 'parked') {
        t.clock.advance(3 * DAY_MS);
      } else if (end === 'landed') {
        await t.store.run(
          "UPDATE jobs SET state='succeeded',started_at=1 WHERE id=?",
          [id]
        );
        await t.store.run(
          "INSERT INTO audit(id,at,actor,via,action,target,data) VALUES('a',?,'x','merge-queue','merge.landed',?,'{}')",
          [t.clock.now(), id]
        );
      } else {
        const leased = await t.services.queue.lease({ nodeId: 'lead' });
        assert.equal(leased?.id, id);
        const token = String(leased?.leaseToken);
        await (end === 'failed'
          ? t.services.queue.fail(id, token, { error: 'no' })
          : t.services.queue.complete(id, token, {
              metadata: { committed: false },
            }));
      }

      await pass(t, p);
      await pass(t, p);
      await broke(t, p, 1);
      await pass(t, p);

      const told = await asked(t);
      assert.equal(told.length, 1, told.join('\n'));
      assert.match(told[0], says);
      const jobs = await repairs(t);
      assert.equal(jobs.length, 1);
    });
  }

  it(`takes back a queued job, quietly, once the check is green or repairs are off (${driver})`, async () => {
    await using s = await setup(driver);
    const { t, p } = s;
    await broke(t, p, 1);
    await pass(t, p);
    await result(t, p, { commit: 2, result: 'passed' });
    await pass(t, p);
    const ended = await repairs(t);
    assert.deepEqual(
      ended.map(job => job.state),
      ['cancelled']
    );

    await broke(t, p, 3, { commands: [lint] });
    await pass(t, p);
    await turn(t, p, false);
    await pass(t, p);
    const ended2 = await repairs(t);
    assert.deepEqual(
      ended2.map(job => job.state),
      ['cancelled', 'cancelled']
    );
    const byHand = await asked(t);
    assert.deepEqual(byHand, []);
  });

  it(`is left alone by the pass over red steps, with its review (${driver})`, async () => {
    await using s = await setup(driver);
    const { t, p } = s;
    await broke(t, p, 1);
    await pass(t, p);
    const [{ id, metadata }] = await repairs(t);
    await t.services.queue.enqueue(
      { project: p, title: 'Review', prompt: 'x', mode: 'ro', parentId: id },
      { by: 'review-autopilot' }
    );
    const unfinished = await t.services.ci.unfinished();
    assert.ok(unfinished.has(p));
    // CI is not observed for a repository that is not on GitHub.
    await t.services.projects.update(p, {
      source: 'https://example.com/a.git',
    });

    await t.services.ci.repair(p, {});

    assert.equal(metadata.ciRepair.startsWith(LANDED), true);
    const ended3 = await repairs(t);
    assert.deepEqual(
      ended3.map(job => job.state),
      ['queued', 'queued']
    );
  });

  it(`takes the red of a node that could lead, and adds a later one to the job (${driver})`, async () => {
    await using s = await setup(driver);
    const { t, p } = s;
    await land(t, p, 1);
    await result(t, p, { commit: 1, result: 'failed', node: 'away' });
    await result(t, p, { commit: 1, result: 'failed' });
    await t.services.checkHistory.settlePlans(p, main);
    await pass(t, p);
    await result(t, p, { commit: 2, result: 'passed' });
    await broke(t, p, 3);
    await pass(t, p);

    const jobs = await repairs(t);
    assert.equal(jobs.length, 1);
    const plans = /** @type {any} */ (
      await t.services.kv.get('checks.plans', p)
    );
    assert.deepEqual(
      plans.list.map((/** @type {any} */ r) => r.left[0].fix.job),
      [jobs[0].id, jobs[0].id]
    );
  });

  it(`keeps the mark of an issue's work on its repair (${driver})`, async () => {
    await using s = await setup(driver);
    const { t, p } = s;
    const work = await land(t, p, 1);
    await t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
      JSON.stringify({ issueTask: true }),
      work,
    ]);
    await result(t, p, { commit: 1, result: 'failed' });
    await t.services.checkHistory.settlePlans(p, main);

    await pass(t, p);

    const [{ metadata }] = await repairs(t);
    assert.ok(metadata.issueTask);
  });

  it(`keeps what waits for a repair, and wrong choices longer than others (${driver})`, async () => {
    await using s = await setup(driver);
    const { t, p } = s;
    const first = await broke(t, p, 1);
    const plans = /** @type {any} */ (
      await t.services.kv.get('checks.plans', p)
    );
    const [record] = plans.list;
    const held = (/** @type {number} */ i) => ({
      ...record,
      entry: `held${i}`,
      sha: sha(100 + i),
      left: [{ ...record.left[0], end: 'held', fix: undefined }],
    });
    const seen = (/** @type {number} */ i) => ({
      ...record,
      entry: `seen${i}`,
      sha: sha(500 + i),
      left: [{ ...record.left[0], end: 'wrong', fix: undefined }],
    });
    await t.services.kv.set('checks.plans', p, {
      ...plans,
      list: [
        record,
        seen(0),
        ...Array.from({ length: 199 }, (_, i) => held(i)),
      ],
    });

    await broke(t, p, 2);

    const kept = /** @type {any} */ (
      await t.services.kv.get('checks.plans', p)
    );
    const entries = kept.list.map((/** @type {any} */ r) => r.entry);
    // The new one has not landed as it is noted, so it does not count yet.
    assert.equal(entries.length, 201);
    assert.ok(entries.includes(first) && entries.includes('seen0'));
    assert.ok(!entries.includes('held0'));
  });
}
