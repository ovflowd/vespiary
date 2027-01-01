import assert from 'node:assert/strict';
import { it } from 'node:test';

import { checkChoices, chosenOverrides } from '../check-choices.mjs';
import { localItem } from '../check-results.mjs';
import { listMark, stepsOf } from '../check-steps.mjs';

const lint = ['npm', 'run', 'lint'];
const unit = ['npm', 'test'];
const changed = ['npm', 'run', 'test:changed'];

/** @param {unknown} [plans] - What the queue noted
 * @returns {any} Just what the two functions read */
const services = plans => ({
  jobs: {
    get: async (/** @type {string} */ id) => {
      if (id === 'gone') {
        throw new Error('No such job');
      }
      return { id };
    },
  },
  settings: {
    get: async (/** @type {string} */ name) =>
      name === 'swarm' ? { review: { enabled: true, maxRounds: 3 } } : {},
  },
  kv: { get: async () => plans },
});

/** @param {Record<string,unknown>} [set] - More overrides
 * @param {string[][]} [checks] - Of the queue
 * @returns {any} A project */
const project = (set, checks = [lint, unit]) => ({
  id: 'p',
  sourceKind: 'git',
  pushBranches: true,
  providerOverrides: {
    spawn: { requireApproval: true },
    mergeQueue: { enabled: true, checks },
    ...set,
  },
});

/** @param {any} before - A project
 * @param {Parameters<typeof chosenOverrides>[2]} choice - What somebody chose
 * @returns {Promise<any>} The project as it is then */
async function chosen(before, choice) {
  const next = await chosenOverrides(services(), before, choice);
  return next ? { ...before, providerOverrides: next } : before;
}

/** @param {any} of - A project
 * @returns {string[]} When each check runs */
const runs = of =>
  stepsOf({ checks: of.providerOverrides.mergeQueue.checks }, of).steps.map(
    step => step.run
  );

it('says of an upgraded project that every check runs, as before', async () => {
  const found = await checkChoices(services(), project());

  assert.equal(found.mode, 'everything');
  assert.equal(found.chosen, false);
  assert.equal(found.queue, true);
  assert.equal(found.reviewer, true);
  assert.deepEqual(
    found.steps.map(step => [step.id, step.name, step.run, step.alone]),
    [
      [localItem(lint), 'npm run lint', 'always', false],
      [localItem(unit), 'npm test', 'always', false],
    ]
  );
  // Kept, though nothing was left out: no check is tried after it.
  const all = await chosen(project(), { mode: 'everything' });
  assert.deepEqual(all.providerOverrides.checkSteps, {
    everything: [],
    checkAll: true,
    steps: [],
  });
  const again = await chosenOverrides(services(), all, { mode: 'everything' });
  assert.equal(again, undefined);
  // A time for one check then needs no other choice first.
  const one = await chosen(all, {
    runs: { [localItem(unit)]: 'after-landing' },
  });
  assert.equal('checkAll' in one.providerOverrides.checkSteps, false);
  assert.deepEqual(runs(one), ['always', 'after-landing']);
});

it('lets every check go when it matters, never without a person', async () => {
  const before = project(undefined, [lint, unit, changed]);

  const after = await chosen(before, { mode: 'needed' });

  assert.deepEqual(after.providerOverrides.spawn, { requireApproval: true });
  assert.deepEqual(
    after.providerOverrides.mergeQueue,
    before.providerOverrides.mergeQueue
  );
  assert.deepEqual(runs(after), [
    'when-it-matters',
    'when-it-matters',
    'when-it-matters',
  ]);
  const { steps } = after.providerOverrides.checkSteps;
  assert.deepEqual(
    steps.map((/** @type {any} */ step) => [step.name, step.skipAlone]),
    [
      ['npm run lint', false],
      ['npm test', false],
      ['npm run test changed', false],
    ]
  );
});

it('turns off and on again without losing what was chosen', async () => {
  const listed = project({
    checkSteps: {
      everything: ['test/fixtures/**'],
      steps: [
        { name: 'unit', command: unit, run: 'after-landing', skipAlone: true },
      ],
    },
  });

  const off = await chosen(listed, { mode: 'everything' });
  assert.equal(off.providerOverrides.checkSteps.checkAll, true);
  assert.deepEqual(runs(off), ['always', 'always']);
  assert.notEqual(listMark(off), listMark(listed));
  const shown = await checkChoices(services(), off);
  assert.equal(shown.mode, 'everything');

  const on = await chosen(off, { mode: 'needed' });
  assert.equal('checkAll' in on.providerOverrides.checkSteps, false);
  assert.deepEqual(runs(on), ['always', 'after-landing']);
  assert.equal(on.providerOverrides.checkSteps.steps[0].skipAlone, true);
});

it('sets one check, and refuses what it cannot tell', async () => {
  const one = await chosen(project(), {
    runs: { [localItem(unit)]: 'after-landing' },
  });
  assert.deepEqual(runs(one), ['always', 'after-landing']);

  const none = await chosenOverrides(services(), project(), {
    runs: { [localItem(unit)]: 'always' },
  });
  assert.equal(none, undefined);

  await assert.rejects(
    chosen(project(), { runs: { [localItem(changed)]: 'always' } }),
    { code: 'E_CONFLICT' }
  );
  const off = await chosen(one, { mode: 'everything' });
  await assert.rejects(
    chosen(off, { runs: { [localItem(lint)]: 'after-landing' } }),
    { code: 'E_INVALID' }
  );
  // A newer release may have written it.
  const unreadable = project({ checkSteps: { steps: [], later: true } });
  await assert.rejects(chosen(unreadable, { mode: 'needed' }), {
    code: 'E_CONFLICT',
  });
  const shown = await checkChoices(services(), unreadable);
  assert.equal(shown.unreadable, true);
  assert.equal(shown.mode, 'everything');
});

it('drops a step whose check is gone, so the list can be saved', async () => {
  const stale = project({
    checkSteps: { steps: [{ name: 'e2e', command: ['e2e'] }] },
  });

  const after = await chosen(stale, { mode: 'needed' });

  assert.deepEqual(
    after.providerOverrides.checkSteps.steps.map(
      (/** @type {any} */ step) => step.name
    ),
    ['npm run lint', 'npm test']
  );
});

/** @param {Record<string,unknown>} item - What came of it
 * @returns {Record<string,unknown>} A left-out check of a plan */
const left = item => ({
  name: 'unit',
  items: [localItem(unit)],
  estimated: true,
  ...item,
});

it('counts what was left out, and what came of it', async () => {
  const plans = {
    list: [
      { landedAt: 1, left: [left({ end: 'held' })] },
      { landedAt: 2, left: [left({ end: 'wrong' })] },
      // It ran for the landing, so that one left nothing out.
      { landedAt: 3, left: [left({ on: 'abc' })] },
      { left: [left({})] },
    ],
    off: { mark: listMark(project()), at: 1 },
  };

  const found = await checkChoices(services(plans), project());

  assert.deepEqual(
    found.steps.map(step => [step.skipped, step.wrong]),
    [
      [0, 0],
      [2, 1],
    ]
  );
  assert.deepEqual(found.record, { held: 1, tried: 2 });
  assert.equal(found.stopped, true);
});

it('keeps secrets of a command out of names', async () => {
  const secret = ['run', `--token=ghp_${'a'.repeat(36)}`];
  const before = project(undefined, [secret]);

  const after = await chosen(before, { mode: 'needed' });
  const found = await checkChoices(services(), after);

  assert.doesNotMatch(found.steps[0].name, /ghp_a/);
  assert.doesNotMatch(found.steps[0].command, /ghp_a/);
});

it('takes no leave to be left out unseen from a check that always ran', async () => {
  const listed = project({
    checkSteps: {
      steps: [{ name: 'unit', command: unit, skipAlone: true }],
    },
  });
  const shown = await checkChoices(services(), listed);
  assert.equal(shown.steps[1].alone, false);

  for (const choice of /** @type {Parameters<typeof chosen>[1][]} */ ([
    { mode: 'needed' },
    { runs: { [localItem(unit)]: 'after-landing' } },
  ])) {
    const after = await chosen(listed, choice);

    const [step] = after.providerOverrides.checkSteps.steps;
    assert.notEqual(step.run, 'always');
    assert.equal(step.skipAlone, false);
  }
});

it('allows leaving a check out unseen one by one, and takes it back', async () => {
  const listed = await chosen(project(), { mode: 'needed' });
  const id = localItem(unit);

  const on = await chosen(listed, { alone: { [id]: true } });

  const shown = await checkChoices(services(), on);
  assert.deepEqual(
    shown.steps.map(step => step.alone),
    [false, true]
  );
  const off = await chosen(on, { alone: { [id]: false } });
  assert.deepEqual(off, listed);
  // Also while everything is checked, without turning a check on there.
  const all = await chosen(on, { mode: 'everything' });
  const taken = await chosen(all, { alone: { [id]: false } });
  assert.equal(taken.providerOverrides.checkSteps.checkAll, true);
  assert.equal(taken.providerOverrides.checkSteps.steps[1].skipAlone, false);
  for (const before of [all, project()]) {
    await assert.rejects(chosen(before, { alone: { [id]: true } }), {
      code: 'E_INVALID',
    });
  }
  await assert.rejects(
    chosen(listed, {
      runs: { [id]: 'always' },
      alone: { [id]: true },
    }),
    { code: 'E_INVALID' }
  );
});

/** @param {object} extra - What differs
 * @returns {object} A left-out check that failed, with a secret in its name */
const wrong = extra => ({
  name: `token=ghp_${'a'.repeat(36)}`,
  items: [localItem(lint)],
  end: 'wrong',
  ...extra,
});

it('lists the newest wrong choices, with names scrubbed', async () => {
  const list = Array.from({ length: 25 }, (_, i) => ({
    entry: i === 24 ? 'gone' : `j_${i}`,
    sha: `${i}`,
    at: i,
    ...(i === 23 && { landedAt: 100 }),
    left: [wrong(i === 23 ? { red: 'r', fix: { end: 'told' } } : {})],
  }));

  const { wrongs } = await checkChoices(services({ list }), project());

  assert.equal(wrongs.length, 20);
  const [first, second] = wrongs;
  assert.deepEqual(
    [first.commit, first.at, first.landed, first.red, first.repair],
    ['23', 100, true, 'r', 'person']
  );
  assert.deepEqual(
    [second.commit, second.entry, second.landed],
    ['24', undefined, false]
  );
  assert.doesNotMatch(first.check, /ghp_a/);
  const none = await checkChoices(services(), project());
  assert.deepEqual(none.wrongs, []);
});
