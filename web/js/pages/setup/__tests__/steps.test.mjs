import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

/** @type {Map<string, string>} */
const stored = new Map();

// The router reads the location when it loads.
globalThis.window = /** @type {any} */ ({
  location: { hash: '#/setup' },
  addEventListener() {},
  history: { replaceState() {} },
});
globalThis.localStorage = /** @type {any} */ ({
  getItem: (/** @type {string} */ key) => stored.get(key) ?? null,
  setItem: (/** @type {string} */ key, /** @type {string} */ value) =>
    stored.set(key, value),
});
const { markSkipped, resumeStep, skippedSteps, STEPS, stepStates } =
  await import('../steps.mjs');

const NONE = {};
const SOME = { passkey: true, providers: true, project: true };

describe('setup steps', () => {
  beforeEach(() => stored.clear());

  it('lists seven steps, from the passkey to done', () => {
    assert.deepEqual(
      STEPS.map(step => step.id),
      [
        'passkey',
        'providers',
        'accounts',
        'project',
        'messaging',
        'people',
        'done',
      ]
    );
    for (const step of STEPS) {
      assert.ok(step.title && step.why, `${step.id} has a title and a why`);
    }
  });

  it('marks a step done by its check, not by coming before the current one', () => {
    const states = stepStates(
      { passkey: true, project: true },
      new Set(),
      'messaging'
    );
    assert.equal(states.passkey, 'done');
    assert.equal(states.providers, 'todo');
    assert.equal(states.accounts, 'todo');
    assert.equal(states.project, 'done');
    assert.equal(states.messaging, 'current');
    assert.equal(states.people, 'todo');
  });

  it('says skipped for a step passed over, until its check passes', () => {
    const skipped = new Set(['accounts', 'project']);
    const states = stepStates({ project: true }, skipped, 'people');
    assert.equal(states.accounts, 'skipped');
    assert.equal(states.project, 'done');
  });

  it('keeps the current step done once its check passes', () => {
    assert.equal(
      stepStates({ accounts: true }, new Set(), 'accounts').accounts,
      'done'
    );
  });

  it('resumes at the first step neither done nor skipped', () => {
    assert.equal(resumeStep(NONE, new Set()), 'providers');
    assert.equal(resumeStep(SOME, new Set()), 'accounts');
    assert.equal(resumeStep(SOME, new Set(['accounts'])), 'messaging');
  });

  it('resumes at the end once every step is done or skipped', () => {
    const all = Object.fromEntries(STEPS.map(step => [step.id, true]));
    assert.equal(resumeStep(all, new Set()), 'done');
    assert.equal(
      resumeStep(SOME, new Set(['accounts', 'messaging', 'people'])),
      'done'
    );
  });

  it('remembers skipped steps in this browser, and forgets one once done', () => {
    markSkipped('accounts', true);
    markSkipped('project', true);
    assert.deepEqual([...skippedSteps()], ['accounts', 'project']);
    markSkipped('accounts', false);
    assert.deepEqual([...skippedSteps()], ['project']);
  });

  it('reads a broken stored list as nothing skipped', () => {
    stored.set('vespiary.setup.skipped', '{not json');
    assert.equal(skippedSteps().size, 0);
    stored.set('vespiary.setup.skipped', '{"a":1}');
    assert.equal(skippedSteps().size, 0);
  });
});
