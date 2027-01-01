import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { laneFor } from '#git/queue/policy.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { leaveOutAloneWords } from '../check-step-leave.mjs';
import { listMark, stepsOf, tellUnreadableSteps } from '../check-steps.mjs';
import { protectedProjectFields } from '../settings-owners.mjs';

const lint = ['npm', 'run', 'lint'];
const unit = ['npm', 'test'];
const entry = { name: 'unit', command: unit, run: 'when-it-matters' };

it('reads a project without a list as every check, always', () => {
  const found = stepsOf({ checks: [lint, unit] }, { providerOverrides: {} });

  assert.deepEqual(found.everything, []);
  assert.equal(found.unreadable, undefined);
  assert.deepEqual(
    found.steps.map(step => [step.command, step.run, step.skipAlone]),
    [
      [lint, 'always', false],
      [unit, 'always', false],
    ]
  );
});

it('shows all of a command that it asks to leave out', () => {
  const command = ['sh', '-c', `${'x'.repeat(400)} && ./deploy.sh\u202e`];
  const words = leaveOutAloneWords('demo', undefined, {
    checkSteps: {
      steps: [{ name: 'e2e', command, run: 'after-landing', skipAlone: true }],
    },
  });

  assert.ok(
    words?.includes(
      `“e2e” (“sh -c "${'x'.repeat(400)} && ./deploy.sh\ufffd"”)`
    ),
    words
  );
});

const full = {
  name: 'e2e',
  command: ['npm', 'run', 'e2e'],
  run: 'when-it-matters',
  when: ['src/**'],
  subset: ['node', '--test', '{files}'],
  tests: ['test/**'],
  selects: false,
  whole: ['npm', 'run', 'all'],
  ci: 'build',
  shorten: false,
  skipAlone: true,
};
/** @param {object[]} steps - Of the list
 * @param {object} [more] - The rest of it
 * @returns {Record<string, unknown>} A project's overrides */
const stepList = (steps, more) => ({
  checkSteps: { everything: ['a/**'], steps, ...more },
});

it('asks about every field of a step that may be left out unseen', () => {
  /** @type {Record<string, unknown>} */
  const other = {
    name: 'smoke',
    command: ['true'],
    run: 'after-landing',
    when: ['src/**', 'docs/**'],
    subset: ['node', '{files}'],
    tests: ['spec/**'],
    selects: true,
    whole: ['true'],
    ci: 'test',
    shorten: true,
  };
  const fields = Object.keys(full).filter(name => name !== 'skipAlone');
  assert.deepEqual(Object.keys(other), fields);
  for (const field of fields) {
    const changed = { ...full, [field]: other[field] };
    const words = leaveOutAloneWords(
      'demo',
      stepList([full]),
      stepList([changed])
    );
    assert.ok(words, field);
    const inert = { ...changed, skipAlone: false };
    const before = stepList([{ ...full, skipAlone: false }]);
    assert.equal(
      leaveOutAloneWords('demo', before, stepList([inert])),
      undefined
    );
    const off = stepList([changed], { checkAll: true });
    assert.equal(leaveOutAloneWords('demo', stepList([full]), off), undefined);
  }
  const when = leaveOutAloneWords(
    'demo',
    stepList([full]),
    stepList([{ ...full, when: [] }])
  );
  assert.equal(
    when,
    'change when the check “e2e” (“npm run e2e”) runs for work that lands without a person in the project demo'
  );
  const two = stepList([full, { ...full, name: 'b', command: ['b'] }]);
  const turned = stepList([{ ...full, name: 'b', command: ['b'] }, full]);
  assert.equal(leaveOutAloneWords('demo', two, turned), undefined);
});

it('asks about a pattern of everything that goes, not about a new one', () => {
  const more = stepList([full], { everything: ['a/**', 'b/**'] });
  assert.equal(leaveOutAloneWords('demo', stepList([full]), more), undefined);
  const words = leaveOutAloneWords('demo', more, stepList([full]));
  assert.match(String(words), /for a change of “b\/\*\*”/);
  const inert = { ...full, skipAlone: false };
  const without = stepList([inert], { everything: [] });
  assert.equal(
    leaveOutAloneWords('demo', stepList([inert]), without),
    undefined
  );
});

it('asks before a write stops a step from running whole', () => {
  const defaults = /** @type {any} */ ({});
  const picks = ['npm', 'run', 'changed'];
  const step = { name: 'unit', command: picks, selects: true };
  /** @param {object|undefined} only - The only step, if any
   * @param {string[][]} [checks] - Of the queue
   * @returns {Record<string, unknown>} A project's overrides */
  const project = (only, checks = [picks]) => ({
    mergeQueue: { checks },
    ...(only && { checkSteps: { steps: [only] } }),
  });
  /** @param {Record<string, unknown>} before - As it is
   * @param {Record<string, unknown>} after - As it would be
   * @returns {string|undefined} What is asked */
  const asked = (before, after) =>
    leaveOutAloneWords('demo', before, after, defaults);
  const whole = { ...step, whole: unit };

  assert.match(
    String(asked(project(whole), project({ ...step, selects: false }))),
    /run “npm run changed” for the check “unit” \(“npm run changed”\), which picks its tests itself and runs all of them with “npm test”,/
  );
  assert.ok(asked(project(whole), project(undefined)));
  assert.ok(asked(project(step), project(undefined)));
  assert.ok(asked(project(whole), project({ ...step, whole: ['true'] })));
  assert.equal(asked(project(whole), project(step)), undefined);
  assert.equal(asked(project(step), project(step)), undefined);
  assert.equal(asked(project(whole, [lint]), project(undefined)), undefined);
  // The words for the leave show only the new step.
  const leave = { run: 'when-it-matters', skipAlone: true };
  const leftOut = { ...whole, ...leave };
  const bare = { name: 'unit', command: picks, ...leave };
  for (const before of [leftOut, whole]) {
    assert.match(
      String(asked(project(before), project(bare))),
      /, and run “npm run changed” for the check .* all of them with “npm test”,/
    );
  }
  const other = { ...leftOut, whole: ['true'] };
  assert.doesNotMatch(
    String(asked(project(leftOut), project(other))),
    /, and run “/
  );
});

it('runs every check of a list it cannot read', () => {
  const found = stepsOf(
    { checks: [lint, unit] },
    { providerOverrides: { checkSteps: { steps: [entry], later: true } } }
  );

  assert.ok(found.unreadable);
  assert.deepEqual(
    found.steps.map(step => step.run),
    ['always', 'always']
  );
});

/** As an owner who confirmed it. */
const OWNER = { confirmLoosening: async () => {} };

/** @param {Record<string, unknown>} list - The check steps
 * @returns {Record<string, any>} A patch that stores them */
const listing = list => ({
  providerOverrides: { mergeQueue: { checks: [unit] }, checkSteps: list },
});

for (const driver of DRIVERS) {
  describe(`the list of check steps on ${driver}`, () => {
    it('takes a list only for commands of the queue', async t => {
      const { services, cleanup } = await createTestServices({ driver });
      t.after(cleanup);
      const { projects } = services;
      const save = (/** @type {unknown} */ checkSteps) =>
        projects.update('demo', {
          providerOverrides: /** @type {any} */ ({
            mergeQueue: { checks: [lint, unit] },
            checkSteps,
          }),
        });
      await projects.create({
        name: 'demo',
        sourceKind: 'git',
        source: 'https://example.test/o/demo.git',
      });

      await assert.rejects(
        save({ steps: [{ name: 'e2e', command: ['npm', 'run', 'e2e'] }] }),
        { code: 'E_INVALID' }
      );
      await assert.rejects(save({ steps: [{ ...entry, when: ['*.{a,b}'] }] }), {
        code: 'E_INVALID',
      });
      await assert.rejects(save({ steps: [{ ...entry, subset: unit }] }), {
        code: 'E_INVALID',
      });
      const saved = await save({ steps: [entry] });
      assert.deepEqual(saved.providerOverrides.checkSteps, { steps: [entry] });

      const cleared = await save(null);
      assert.equal('checkSteps' in cleared.providerOverrides, false);
    });

    it('lets no writer that cannot ask allow leaving out unseen', async t => {
      const { services, cleanup } = await createTestServices({ driver });
      t.after(cleanup);
      const { projects } = services;
      const demo = {
        name: 'demo',
        sourceKind: /** @type {const} */ ('git'),
        source: 'https://example.test/o/demo.git',
      };
      const unseen = { steps: [{ ...entry, skipAlone: true }] };
      const refused = { code: 'E_FORBIDDEN', message: /without a person/ };

      // As a seed file or an agent's tool writes, with nobody to ask.
      await assert.rejects(
        projects.create({ ...demo, ...listing(unseen) }),
        refused
      );
      const inert = [
        { ...unseen, checkAll: true },
        { steps: [{ ...entry, run: 'always', skipAlone: true }] },
      ];
      await projects.create(demo);
      for (const list of inert) {
        await projects.update('demo', listing(list));
        await assert.rejects(projects.update('demo', listing(unseen)), refused);
      }
      /** @type {string[]} */
      const asked = [];
      await projects.update('demo', listing(unseen), {
        confirmLoosening: async ({ sentence }) => {
          asked.push(sentence);
        },
      });
      assert.deepEqual(asked, [
        'Let the check “unit” (“npm test”) be left out of work that lands without a person in the project demo',
      ]);
      // What was allowed stays, and can be taken back by anybody.
      await projects.update('demo', listing(unseen));
      await projects.update('demo', listing({ steps: [entry] }));
    });

    it('asks again about a step with another name', async t => {
      const { services, cleanup } = await createTestServices({ driver });
      t.after(cleanup);
      const { projects } = services;
      await projects.create(
        {
          name: 'demo',
          sourceKind: 'git',
          source: 'https://example.test/o/demo.git',
          ...listing({ steps: [{ ...entry, skipAlone: true }] }),
        },
        OWNER
      );
      const renamed = { ...entry, name: 'smoke', skipAlone: true };

      await assert.rejects(
        projects.update('demo', listing({ steps: [renamed] })),
        { code: 'E_FORBIDDEN', message: /“smoke” \(“npm test”\)/ }
      );
    });

    it('takes the leave from a check that the queue stops running', async t => {
      const { services, cleanup } = await createTestServices({ driver });
      t.after(cleanup);
      const { projects, settings } = services;
      await settings.update('mergeQueue', { checks: [unit] });
      const list = { steps: [{ ...entry, skipAlone: true }] };
      /**
       * @param {Record<string, unknown>} [mergeQueue] - Its own checks, or
       * none to follow the defaults
       * @returns {Record<string, any>} Overrides with the list
       */
      const overrides = mergeQueue => ({
        providerOverrides: {
          ...(mergeQueue && { mergeQueue }),
          checkSteps: list,
        },
      });
      for (const [name, own] of /** @type {const} */ ([
        ['own', { checks: [unit] }],
        ['inheriting', undefined],
      ])) {
        const source = `https://example.test/o/${name}.git`;
        await projects.create(
          { name, sourceKind: 'git', source, ...overrides(own) },
          OWNER
        );
      }
      /** @param {string} name - A project
       * @param {boolean} expected - The leave of its step */
      const leave = async (name, expected) => {
        const project = await projects.get(name);
        const stored = /** @type {any} */ (
          project.providerOverrides.checkSteps
        );
        assert.equal(stored.steps[0].skipAlone, expected, name);
      };
      /** @param {string} name - A project
       * @param {string[][]} checks - Its queue from now on, the list as it is */
      const queue = async (name, checks) => {
        const { providerOverrides } = await projects.get(name);
        await projects.update(name, {
          providerOverrides: { ...providerOverrides, mergeQueue: { checks } },
        });
      };

      await queue('own', [['npm', 'run', 'other']]);
      await leave('own', false);
      await queue('own', [unit]);
      await leave('own', false);

      await leave('inheriting', true);
      await settings.update('mergeQueue', { checks: [] });
      await leave('inheriting', false);
      await settings.update('mergeQueue', { checks: [unit] });
      await leave('inheriting', false);
    });

    it('lets no writer that cannot ask stop a step from running whole', async t => {
      const { services, cleanup } = await createTestServices({ driver });
      t.after(cleanup);
      const { projects } = services;
      const step = { ...entry, selects: true, whole: ['npm', 'run', 'all'] };
      await projects.create({
        name: 'demo',
        sourceKind: 'git',
        source: 'https://example.test/o/demo.git',
        ...listing({ steps: [step] }),
      });

      await assert.rejects(
        projects.update('demo', listing(/** @type {any} */ (null))),
        {
          code: 'E_FORBIDDEN',
          message: /^Run “npm test” for the check/,
        }
      );
    });

    it('keeps plans stopped unless an owner changes the list', async t => {
      const { services, cleanup } = await createTestServices({ driver });
      t.after(cleanup);
      const { projects, checkHistory } = services;
      const demo = await projects.create({
        name: 'demo',
        sourceKind: 'git',
        source: 'https://example.test/o/demo.git',
        ...listing({ steps: [entry] }),
      });
      const off = { mark: listMark(demo), at: 1 };
      await services.kv.set('checks.plans', demo.id, {
        list: [],
        wrong: [],
        off,
      });
      /** @param {object} checkSteps - The new list
       * @param {boolean} [restartsPlans] - Whether an owner writes
       * @returns {Promise<boolean>} Whether plans count again */
      const write = async (checkSteps, restartsPlans) => {
        const next = listing(/** @type {any} */ (checkSteps));
        const project = await projects.update('demo', next, {
          restartsPlans,
        });
        const { follow } = await checkHistory.followPlans(
          demo.id,
          listMark(project)
        );
        return follow;
      };

      const other = await write({ steps: [{ ...entry, when: ['a'] }] });
      assert.equal(other, false);
      const owner = await write({ steps: [entry] }, true);
      assert.equal(owner, true);
    });

    it('adds a project whose list names a removed check', async t => {
      const { services, cleanup } = await createTestServices({ driver });
      t.after(cleanup);

      const added = await services.projects.create({
        name: 'demo',
        sourceKind: 'git',
        source: 'https://example.test/o/demo.git',
        providerOverrides: /** @type {any} */ ({
          mergeQueue: { checks: [lint] },
          checkSteps: { steps: [entry] },
        }),
      });

      assert.deepEqual(added.providerOverrides.checkSteps, { steps: [entry] });
    });

    it('tells once about an unreadable list and takes it back', async t => {
      const { services, store, cleanup } = await createTestServices({
        driver,
      });
      t.after(cleanup);
      const project = await services.projects.create({
        name: 'demo',
        sourceKind: 'git',
        source: 'https://example.test/o/demo.git',
      });
      const match = { kind: 'check-steps.unreadable', projectId: project.id };
      const broken = {
        ...project,
        providerOverrides: { checkSteps: { later: true } },
      };
      const alerts = async () => {
        const rows = await store.all(
          "SELECT data FROM events WHERE type = 'alert'"
        );
        return rows.filter(row => JSON.stringify(row.data).includes(match.kind))
          .length;
      };

      await tellUnreadableSteps(services, broken);
      await tellUnreadableSteps(services, broken);
      const once = await alerts();
      assert.equal(once, 1);
      const open = await services.eventsLog.hasFreshAlert(match);
      assert.equal(open, true);

      await tellUnreadableSteps(services, project);
      const still = await services.eventsLog.hasFreshAlert(match);
      assert.equal(still, false);
    });
  });
}

it('binds approvals to a list, once a project has one', async t => {
  const { services, cleanup } = await createTestServices();
  t.after(cleanup);
  const project = await services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://example.test/o/demo.git',
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: { mergeQueue: { enabled: true, checks: [unit] } },
  });
  const ctx = { services };
  const terms = async (/** @type {object} */ extra) => {
    const lane = await laneFor(ctx, {
      ...project,
      providerOverrides: { ...project.providerOverrides, ...extra },
    });
    return lane.terms;
  };

  const without = await terms({});
  const careless = { steps: [entry] };
  const careful = { steps: [{ ...entry, run: 'always' }] };
  const listed = await terms({ checkSteps: careless });
  const stricter = await terms({ checkSteps: careful });
  const removed = await terms({ checkSteps: undefined });
  assert.equal(removed, without);
  assert.equal(new Set([without, listed, stricter]).size, 3);
});

it('leaves a change of the list to owners', () => {
  const project = { providerOverrides: { checkSteps: { steps: [entry] } } };
  for (const checkSteps of [{ steps: [] }, undefined]) {
    const fields = protectedProjectFields(project, {
      providerOverrides: { checkSteps },
    });
    assert.ok(fields.length, JSON.stringify(checkSteps));
  }
});
