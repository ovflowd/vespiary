import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { laneFor } from '#git/queue/policy.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { stepsOf, tellUnreadableSteps } from '../check-steps.mjs';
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
