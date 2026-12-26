import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { SECTION_SCHEMAS } from '#config/settings.mjs';

import {
  addInstancePatch,
  identityOf,
  orchestratorOfActor,
  orchestratorOfScope,
  orchestratorSpecs,
  removeInstancePatch,
  settingsFor,
  updateInstancePatch,
} from '../instances.mjs';

/** @import { Settings } from '#config/types.d.ts' */

const PATHS = { home: '/data', orchestrator: '/data/orchestrator' };

/**
 * @param {unknown} [value]
 * @returns {Settings['orchestrator']}
 */
const section = value => SECTION_SCHEMAS.orchestrator.parse(value);

describe('orchestrator instances', () => {
  it('reads a single-orchestrator section as main alone', () => {
    const specs = orchestratorSpecs(section({ provider: 'codex' }));
    assert.deepEqual(specs, [
      {
        id: 'main',
        provider: 'codex',
        model: null,
        account: null,
        mode: 'tmux',
        enabled: true,
      },
    ]);
  });

  it("merges an orchestrator's own fields over the shared ones", () => {
    const value = section({
      promptAppend: 'house rules',
      fallbacks: ['grok'],
      effort: 'max',
      instances: [{ id: 'night', provider: 'codex', mode: 'headless' }],
    });
    const night = settingsFor(value, 'night');
    assert.equal(night.provider, 'codex');
    assert.equal(night.fallbacks, undefined);
    assert.deepEqual(settingsFor(value, 'main').fallbacks, ['grok']);
    assert.equal(night.effort, undefined);
    assert.equal(night.mode, 'headless');
    assert.equal(night.promptAppend, 'house rules');
    assert.equal(settingsFor(value, 'gone').enabled, false);
  });

  it('keeps the names main always had and gives the others their own', () => {
    assert.deepEqual(identityOf('main', PATHS), {
      id: 'main',
      kv: 'orchestrator',
      dir: '/data/orchestrator',
      scope: 'orchestrator',
      actor: 'token:orchestrator',
      tmuxSession: 'vespiary-orchestrator',
    });
    assert.deepEqual(identityOf('night', PATHS), {
      id: 'night',
      kv: 'orchestrator:night',
      dir: '/data/orchestrators/night',
      scope: 'orchestrator:night',
      actor: 'token:orchestrator:night',
      tmuxSession: 'vespiary-orchestrator-night',
    });
  });

  it('tells which orchestrator a token scope or an actor is', () => {
    assert.equal(orchestratorOfScope('orchestrator'), 'main');
    assert.equal(orchestratorOfScope('orchestrator:night'), 'night');
    assert.equal(orchestratorOfScope('job:j_1'), null);
    assert.equal(orchestratorOfScope(null), null);
    assert.equal(orchestratorOfActor('token:orchestrator:night'), 'night');
    assert.equal(orchestratorOfActor('token:orchestrator'), 'main');
    assert.equal(orchestratorOfActor('passkey:alice'), null);
  });

  it('resets only inherited failover on provider and pin changes', () => {
    for (const id of ['main', 'night']) {
      for (const accountFailover of [undefined, true]) {
        const pin = {
          account: 'old',
          ...(accountFailover && { accountFailover }),
        };
        const value = section({ ...pin, instances: [{ id: 'night', ...pin }] });
        for (const change of /** @type {const} */ ([
          { provider: 'codex' },
          { account: 'new' },
          { account: null },
        ])) {
          const updated = section({
            ...value,
            ...updateInstancePatch(value, id, change),
          });
          assert.equal(
            settingsFor(updated, id).accountFailover,
            accountFailover ? false : undefined
          );
        }
      }
    }
  });

  it('clears inherited account pins on provider changes', () => {
    const pinned = { provider: 'claude', account: 'old' };
    const value = section({
      ...pinned,
      instances: [{ id: 'night', ...pinned }],
    });
    for (const id of ['main', 'night']) {
      for (const [provider, account, expected] of /** @type {const} */ ([
        ['ollama', undefined, null],
        ['mlx', undefined, null],
        ['claude', undefined, 'old'],
        ['codex', 'new', 'new'],
      ])) {
        const patch = updateInstancePatch(value, id, { provider, account });
        const updated = section({ ...value, ...patch });
        assert.equal(settingsFor(updated, id).account, expected);
        assert.equal(
          settingsFor(updated, id === 'main' ? 'night' : 'main').account,
          'old'
        );
      }
    }
  });

  it('adds, changes and removes orchestrators as section patches', () => {
    const value = section({});
    const added = addInstancePatch(value, { id: 'night', provider: 'codex' });
    assert.equal(added.instances?.[0]?.id, 'night');
    const withNight = section({ ...value, ...added });
    assert.throws(
      () => addInstancePatch(withNight, { id: 'night' }),
      /already exists/
    );
    assert.throws(
      () => addInstancePatch(value, { id: 'main' }),
      /E_INVALID|main/
    );
    assert.throws(() => addInstancePatch(value, { id: 'Bad Id' }), /lowercase/);
    assert.deepEqual(
      updateInstancePatch(withNight, 'main', {
        model: 'opus',
        mode: undefined,
      }),
      { model: 'opus' }
    );
    assert.deepEqual(
      updateInstancePatch(withNight, 'main', { fallbacks: null }),
      { fallbacks: null },
      'back to staying put'
    );
    const changed = updateInstancePatch(withNight, 'night', { enabled: false });
    assert.equal(changed.instances?.[0]?.enabled, false);
    assert.equal(changed.instances?.[0]?.provider, 'codex');
    assert.throws(() => updateInstancePatch(value, 'nope', {}), /not found/);
    assert.deepEqual(removeInstancePatch(withNight, 'night'), {
      instances: [],
    });
    assert.throws(() => removeInstancePatch(withNight, 'main'), /disable/);
    assert.throws(() => removeInstancePatch(value, 'nope'), /not found/);
  });

  it('refuses a local model as a fallback, which has no accounts', () => {
    assert.throws(
      () => section({ fallbacks: ['grok', 'ollama'] }),
      /only to providers with accounts/
    );
  });

  it('refuses duplicate ids in the section', () => {
    assert.throws(() => section({ instances: [{ id: 'a' }, { id: 'a' }] }));
  });
});
