/** Which checks a change could do without is tried while every check runs, and
 * after enough right trials a person is asked once. */

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { checkChoices } from '#services/check-choices.mjs';
import { localItem } from '#services/check-results.mjs';
import { rowsOf, saveResults } from '#services/check-rows.mjs';
import { ASKED, noteAsked } from '#services/check-trials.mjs';
import { planQuestion } from '#services/review/plan-question.mjs';
import { addOwner, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { askToLeaveOut } from '../ask-left-out.mjs';
import { control } from '../control.mjs';
import { eachQueue } from '../each-queue.mjs';
import { processProject } from '../processor.mjs';
import {
  activateGrant,
  entriesOf,
  lab,
  settle,
  submitAll,
} from './queue-lab.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Lab } from './queue-lab.mjs' */

const test = ['npm', 'test'];
// Its command has a `:`, which the line of a plan must not.
const e2e = ['npm', 'run', 'test:e2e'];
const NAME = 'npm run test e2e';
const failed = `1-${'b'.repeat(64)}`;
const report = `APPROVED\n\n\`\`\`vespiary-plan\n${NAME}: skip 97 No page reads it.\n\`\`\`\n\`\`\`vespiary-review\n{}\n\`\`\``;

/** A queue of a project without a list of steps, both checks with results.
 * @param {TestServices} t - Scratch home
 * @param {{approvalMode?:string,results?:number,durationMs?:number,checks?:string[][]}} [options] - What differs
 * @returns {Promise<{repo:Lab,broken:{on:boolean}}>} The queue */
async function plain(t, options = {}) {
  const { approvalMode = 'per-entry', results = 12 } = options;
  const checks = options.checks ?? [test, e2e];
  const repo = await lab(t, { checks, approvalMode });
  const { p, hooks, ctx } = repo;
  for (const id of ['node', ctx.nodeId]) {
    await t.store.run(
      "INSERT INTO nodes(id,name,role,version,started_at,last_seen_at) VALUES(?,?,'member','0.3.0',1,1)",
      [id, `${id}-name`]
    );
  }
  hooks.nodes = ['node', ctx.nodeId];
  const broken = { on: false };
  hooks.check = async (ref, job) => {
    const ran = /** @type {string[][]} */ (job.metadata.checks);
    const fails = (/** @type {string[]} */ command) =>
      broken.on && ref !== 'main' && command[2] === e2e[2];
    hooks.checkRuns = ran.map((command, index) => ({
      command: JSON.stringify(command),
      index,
      code: Number(fails(command)),
      reason: 'exit',
      durationMs: 300_000,
    }));
    return ran.map(command => (fails(command) ? failed : 'ok'));
  };
  for (const command of checks) {
    for (let i = 0; i < results; i++) {
      const source = {
        project: p.id,
        run: `old${i}`,
        job: null,
        node: '',
        sha: String(i).padStart(40, '0'),
        branch: 'main',
        event: '',
        landed: true,
        at: ctx.clock.now() - 1000 + i,
      };
      const step = {
        item: localItem(command),
        kind: /** @type {const} */ ('local'),
        name: command.join(' '),
        result: /** @type {const} */ ('passed'),
        durationMs: options.durationMs ?? 300_000,
        failures: null,
        tests: [],
      };
      await saveResults(t, rowsOf(source, [step]));
    }
  }
  return { repo, broken };
}

/** @param {Lab} repo - Queue
 * @param {string} name - New file
 * @returns {Promise<string>} Work whose review says to skip e2e */
async function submit(repo, name) {
  const ids = await submitAll(repo, [name]);
  await repo.t.store.run(
    "UPDATE jobs SET result_summary=? WHERE kind='review' AND parent_id=?",
    [report, ids[name]]
  );
  return ids[name];
}

/** @param {Lab} repo - Queue
 * @param {string} id - Work
 * @param {string} state - Where it stops
 * @returns {Promise<any>} Its entry */
async function settled(repo, id, state) {
  await settle(repo, async () => {
    const entries = await entriesOf(repo);
    const entry = entries.get(id);
    return entry?.state === state && Boolean(entry?.decisionRef);
  });
  await processProject(repo.ctx, repo.p);
  const entries = await entriesOf(repo);
  return entries.get(id);
}

/** @param {Lab} repo - Queue
 * @returns {Promise<any>} The stored plans */
const plans = repo => repo.t.services.kv.get('checks.plans', repo.p.id);

/** @param {Lab} repo - Queue
 * @param {string} kind - Of an alert
 * @returns {Promise<any[]>} Its alerts, ended or not */
async function alerts(repo, kind) {
  const rows = await repo.t.store.all(
    'SELECT CAST(data AS TEXT) AS data,alert_closed_at FROM events'
  );
  return rows.filter(row => String(row.data).includes(`"${kind}"`));
}

/** @param {Lab} repo - Queue
 * @param {number} count - Right trials of e2e to add
 * @param {{end?:'held'|'wrong',from?:number,check?:string[]}} [as] - How they
 * ended, and of which check */
async function trials(
  repo,
  count,
  { end = 'held', from = 0, check = e2e } = {}
) {
  for (let i = from; i < from + count; i++) {
    const sha = `c${i}`.padStart(40, '0');
    await repo.t.services.checkHistory.notePlan(repo.p.id, {
      entry: `w${i}`,
      sha,
      branch: 'main',
      folder: '',
      left: [
        {
          name: NAME,
          items: [localItem(check)],
          run: check,
          estimated: true,
          trial: true,
          end,
        },
      ],
    });
  }
}

/** @param {Lab} repo - Queue
 * @returns {Promise<any>} What the page shows */
const choices = async repo => {
  const project = await repo.t.services.projects.get(repo.p.id);
  return checkChoices(repo.t.services, project);
};

for (const driver of DRIVERS) {
  it(`tries a check that nobody chose, and still runs it (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { repo } = await plain(t);
    const deps = { ...t, ...t.services };
    const question = await planQuestion(/** @type {any} */ (deps), repo.p);
    assert.match(String(question), new RegExp(`- ${NAME}: npm run test:e2e`));

    const id = await submit(repo, 'a');
    const waiting = await settled(repo, id, 'needs decision');
    assert.equal(waiting.plan, undefined);
    const job = await t.services.jobs.get(waiting.checks.at(-1));
    assert.deepEqual(job.metadata.checks, [test, e2e]);
    const before = await plans(repo);
    assert.deepEqual(
      before.list[0].left.map((/** @type {any} */ item) => [
        item.name,
        item.trial,
        item.end,
      ]),
      [[NAME, true, undefined]]
    );

    await addOwner(t, 'owner');
    const { candidate, base } = waiting;
    const input = { action: /** @type {const} */ ('approve'), id, candidate };
    await control(repo.ctx, { ...input, expected: base }, 'person:owner', true);
    const landed = await settled(repo, id, 'landed');
    assert.equal(landed.plan, undefined);
    await processProject(repo.ctx, repo.p);
    const after = await plans(repo);
    assert.equal(after.list[0].left[0].end, 'held');
    assert.equal(after.list[0].job, undefined);
  });

  it(`says nothing of a trial that was wrong (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { repo, broken } = await plain(t);
    broken.on = true;
    const id = await submit(repo, 'a');
    await settle(repo, async () => {
      const found = await plans(repo);
      return found?.list[0]?.left[0].end === 'wrong';
    });
    const stored = await plans(repo);
    assert.equal(stored.list[0].entry, id);
    assert.equal(stored.list[0].left[0].end, 'wrong');
    assert.equal(stored.list[0].job, undefined);
    assert.equal(stored.wrong.length, 1);
    for (const kind of ['checks.left-out', 'checks.follow-off']) {
      const told = await alerts(repo, kind);
      assert.deepEqual(told, []);
    }
    const { steps } = await choices(repo);
    assert.equal(steps[1].wrong, 0);
  });

  it(`tries nothing where a yes would change nothing (${driver})`, async () => {
    const cases = [
      { approvalMode: 'standing' },
      { results: 9 },
      { durationMs: 30_000 },
      { checks: [e2e] },
    ];
    for (const options of cases) {
      await using t = await createTestServices({ driver });
      const { repo } = await plain(t, options);
      if (options.approvalMode) {
        await activateGrant(repo);
      }
      const deps = { ...t, ...t.services };
      const question = await planQuestion(/** @type {any} */ (deps), repo.p);
      assert.equal(question, undefined, JSON.stringify(options));
    }
    await using t = await createTestServices({ driver });
    const { repo } = await plain(t);
    const all = {
      ...repo.p,
      providerOverrides: {
        ...repo.p.providerOverrides,
        checkSteps: { checkAll: true, steps: [] },
      },
    };
    const deps = { ...t, ...t.services };
    const asked = await planQuestion(/** @type {any} */ (deps), all);
    assert.equal(asked, undefined);
  });

  it(`asks once after ten right trials, and takes a no for good (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { repo } = await plain(t);
    await trials(repo, 9);
    await askToLeaveOut(repo.ctx, repo.p);
    const none = await alerts(repo, 'checks.suggest');
    assert.deepEqual(none, []);
    const early = await choices(repo);
    assert.deepEqual(early.suggested, []);

    await trials(repo, 1, { from: 9 });
    await askToLeaveOut(repo.ctx, repo.p);
    await askToLeaveOut(repo.ctx, repo.p);
    const told = await alerts(repo, 'checks.suggest');
    assert.equal(told.length, 1);
    assert.match(String(told[0].data), /takes about 5 min\. In 10 of 10/);
    assert.match(String(told[0].data), /\/projects\?checks=/);
    const id = localItem(e2e);
    const found = await choices(repo);
    assert.deepEqual(found.suggested, [
      { id, name: 'npm run test:e2e', minutes: 5, held: 10 },
    ]);
    assert.deepEqual(found.record, { held: 0, tried: 0 });

    const project = await t.services.projects.get(repo.p.id);
    const land = /** @type {any} */ (project.providerOverrides.land);
    const off = await checkChoices(t.services, {
      ...project,
      providerOverrides: {
        ...project.providerOverrides,
        land: { ...land, enabled: false },
      },
    });
    assert.deepEqual(off.suggested, []);

    await noteAsked(t.services, repo.p.id, id, { no: true });
    await askToLeaveOut(repo.ctx, repo.p);
    const kept = await choices(repo);
    assert.deepEqual(kept.suggested, []);
    const asked = await t.services.kv.get(ASKED, repo.p.id);
    assert.equal(/** @type {any} */ (asked)[id].no, true);
  });

  it(`takes the question back after a wrong trial (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { repo } = await plain(t);
    await trials(repo, 10);
    await askToLeaveOut(repo.ctx, repo.p);
    await trials(repo, 1, { from: 10, end: 'wrong' });
    const found = await choices(repo);
    assert.deepEqual(found.suggested, []);
    await askToLeaveOut(repo.ctx, repo.p);
    const [told] = await alerts(repo, 'checks.suggest');
    assert.ok(told.alert_closed_at);
  });

  it(`keeps an open trial when the record is written again (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { repo } = await plain(t);
    const { checkHistory } = t.services;
    const record = { entry: 'w', sha: 'a', branch: 'main', folder: '' };
    const item = { items: [localItem(e2e)], run: e2e, estimated: true };
    const other = { ...item, name: 'test', items: [localItem(test)] };
    await checkHistory.notePlan(repo.p.id, {
      ...record,
      left: [{ ...item, name: NAME, trial: true }],
    });
    await checkHistory.notePlan(repo.p.id, { ...record, left: [other] });
    let stored = await plans(repo);
    assert.deepEqual(
      stored.list[0].left.map((/** @type {any} */ one) => one.name),
      [NAME, 'test']
    );
    // Once the check is really left out, its trial gives way.
    await checkHistory.notePlan(repo.p.id, {
      ...record,
      left: [{ ...item, name: NAME }],
    });
    stored = await plans(repo);
    assert.deepEqual(
      stored.list[0].left.map((/** @type {any} */ one) => one.trial),
      [undefined]
    );
  });
}

for (const driver of DRIVERS) {
  it(`lets a trial stop nothing and wait for nothing (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { repo } = await plain(t);
    await trials(repo, 2, { end: 'wrong' });
    const { checkHistory } = t.services;
    const { follow } = await checkHistory.followPlans(repo.p.id, 'list');
    assert.equal(follow, true);

    await checkHistory.notePlan(repo.p.id, {
      entry: 'open',
      sha: 'd'.repeat(40),
      branch: 'main',
      folder: '',
      left: [
        {
          name: NAME,
          items: [localItem(e2e)],
          run: e2e,
          estimated: true,
          trial: true,
        },
      ],
    });
    const landing = { commits: ['d'.repeat(40)], ran: {} };
    await checkHistory.planLanded(repo.p.id, 'main', landing);
    t.clock.advance(4 * 24 * 60 * 60_000);
    const steps = [/** @type {any} */ ({ command: e2e })];
    const { facts } = await checkHistory.planFacts(repo.p.id, {
      steps,
      folder: '',
    });
    assert.equal(facts[0].waiting, false);

    await noteAsked(t.services, repo.p.id, localItem(e2e), { no: true });
    await t.services.checkHistory.followPlans(repo.p.id, 'x');
    await t.services.projects.update(repo.p.id, {
      source: 'https://example.test/other.git',
    });
    const forgotten = await t.services.kv.get(ASKED, repo.p.id);
    assert.equal(forgotten, undefined);
  });
}

/** @param {Lab} repo - Queue
 * @returns {Promise<number>} Its questions that still ask for an answer */
async function open(repo) {
  const told = await alerts(repo, 'checks.suggest');
  return told.filter(row => !row.alert_closed_at).length;
}

/** @param {Lab} repo - Queue
 * @param {Record<string,any>} change - Of its stored settings
 * @returns {Promise<any>} The project with them */
async function withSettings(repo, change) {
  const { providerOverrides } = await repo.t.services.projects.get(repo.p.id);
  return repo.t.services.projects.update(repo.p.id, {
    providerOverrides: /** @type {any} */ ({ ...providerOverrides, ...change }),
  });
}

for (const driver of DRIVERS) {
  it(`loses no answer to a note written at the same time (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { kv } = t.services;
    for (let i = 0; i < 20; i++) {
      // A first write finds no row yet, every other round an existing one.
      const project = `p${i}`;
      if (i % 2) {
        await kv.set(ASKED, project, { old: { ms: 1 } });
      }
      await Promise.all([
        noteAsked(t.services, project, 'a', { no: true }),
        noteAsked(t.services, project, 'b', { ms: 2 }),
      ]);
      const stored = /** @type {any} */ (await kv.get(ASKED, project));
      assert.deepEqual(
        [stored.a, stored.b],
        [{ no: true }, { ms: 2 }],
        project
      );
    }
  });

  it(`ends a question that cannot be put, and asks again once it can (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { repo } = await plain(t);
    await trials(repo, 10);
    await askToLeaveOut(repo.ctx, repo.p);
    const first = repo.p;
    const land = /** @type {any} */ (first.providerOverrides.land);
    const ways = [
      { land: { ...land, approvalMode: 'automatic' } },
      { mergeQueue: { checks: [test] } },
      { land: { ...land, enabled: false } },
    ];
    for (const [i, way] of ways.entries()) {
      const changed = await withSettings(repo, way);
      // The queue of a project that has none gets no pass of its own.
      await eachQueue(repo.ctx, askToLeaveOut);
      const ended = await open(repo);
      assert.equal(ended, 0, `ended ${i}`);
      await askToLeaveOut(repo.ctx, changed);
      const still = await open(repo);
      assert.equal(still, 0, `stays ended ${i}`);
      await repo.t.services.projects.update(first.id, {
        providerOverrides: /** @type {any} */ (first.providerOverrides),
      });
      await eachQueue(repo.ctx, askToLeaveOut);
      await eachQueue(repo.ctx, askToLeaveOut);
      const again = await open(repo);
      assert.equal(again, 1, `asked again ${i}`);
    }
    const found = await choices(repo);
    assert.equal(found.suggested.length, 1);
  });

  it(`ends the question of a project that got another repository (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { repo } = await plain(t);
    await trials(repo, 10);
    await askToLeaveOut(repo.ctx, repo.p);
    const asked = await open(repo);
    assert.equal(asked, 1);
    await t.services.projects.update(repo.p.id, {
      source: 'https://example.test/other.git',
    });
    const left = await open(repo);
    assert.equal(left, 0);
  });

  it(`keeps a long command out of the title of its question (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const long = ['npm', 'run', 'x\n'.repeat(500)];
    const { repo } = await plain(t, { checks: [test, long] });
    await trials(repo, 10, { check: long });
    await askToLeaveOut(repo.ctx, repo.p);
    const [told] = await alerts(repo, 'checks.suggest');
    const data = JSON.parse(String(told.data));
    assert.ok(data.alertTitle.length < 90, data.alertTitle);
    assert.ok(data.text.length < 500, data.text);
    assert.doesNotMatch(data.alertTitle, /\n/);
  });
}
