import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { createDefaultModules, createModuleRegistry } from '#src/modules.mjs';
import { StoreAway } from '#store/errors.mjs';
import { waitUntil } from '#test/wait.mjs';

/** @import { Module, ModuleContext } from '#src/types.d.ts' */

/**
 * Creates a module that records its starts and stops.
 *
 * @param {string[]} log - Receives `start <name>` and `stop <name>`
 * @param {string} name - Module name
 * @param {Partial<Module>} [extra] - Overrides, such as `leaderOnly` or a
 * failing `start`
 * @returns {Module} The module
 */
const recorder = (log, name, extra = {}) => ({
  name,
  async start() {
    log.push(`start ${name}`);
  },
  async stop() {
    log.push(`stop ${name}`);
  },
  ...extra,
});

/**
 * Creates the slice of a module context the registry reads.
 *
 * @param {{ leader: boolean }} state - Mutable leadership, read by `isLeader()`
 * @returns {ModuleContext} The context
 */
const context = state =>
  /** @type {ModuleContext} */ (
    /** @type {unknown} */ ({
      log: createLogger({ level: 'silent' }),
      isLeader: () => state.leader,
    })
  );

describe('module registry', () => {
  it('starts node modules always and leader modules only while leader', async () => {
    /** @type {string[]} */
    const log = [];
    const state = { leader: false };
    const registry = createModuleRegistry({
      modules: [
        recorder(log, 'executor'),
        recorder(log, 'orchestrator', { leaderOnly: true }),
        recorder(log, 'metrics'),
      ],
      ctx: context(state),
    });
    await registry.start();
    assert.deepEqual(log, ['start executor', 'start metrics']);
    state.leader = true;
    await registry.setLeader(true);
    await registry.setLeader(true);
    assert.equal(registry.isRunning('orchestrator'), true);
    await registry.setLeader(false);
    assert.equal(registry.isRunning('orchestrator'), false);
    await registry.setLeader(true);
    await registry.stop();
    assert.deepEqual(log, [
      'start executor',
      'start metrics',
      'start orchestrator',
      'stop orchestrator',
      'start orchestrator',
      'stop metrics',
      'stop orchestrator',
      'stop executor',
    ]);
    await registry.setLeader(true);
    assert.equal(registry.isRunning('orchestrator'), false);
  });

  it('serializes flapping leadership and survives failing or hanging modules', async () => {
    /** @type {string[]} */
    const log = [];
    const registry = createModuleRegistry({
      modules: [
        recorder(log, 'broken', {
          async start() {
            throw new Error('nope');
          },
        }),
        recorder(log, 'slow', {
          leaderOnly: true,
          async stop() {
            log.push('stop slow (hangs)');
            await new Promise(() => {});
          },
        }),
      ],
      ctx: context({ leader: true }),
      stopTimeoutMs: 20,
      leaderStopTimeoutMs: 20,
    });
    await registry.start();
    assert.equal(registry.isRunning('broken'), false);
    assert.equal(registry.isRunning('slow'), true);
    const transitions = [
      registry.setLeader(false),
      registry.setLeader(true),
      registry.setLeader(false),
    ];
    await Promise.all(transitions);
    assert.deepEqual(
      log,
      ['start slow', 'stop slow (hangs)'],
      'a module whose stop hangs is never started twice'
    );
    assert.equal(registry.isStopping('slow'), true);
    await registry.stop();
  });

  it('starts a module again once its late stop settles, if this node still leads', async () => {
    /** @type {string[]} */
    const log = [];
    const state = { leader: true };
    const stopGate = Promise.withResolvers();
    const registry = createModuleRegistry({
      modules: [
        recorder(log, 'orchestrator', {
          leaderOnly: true,
          async stop() {
            log.push('stop orchestrator');
            await stopGate.promise;
          },
        }),
      ],
      ctx: context(state),
      leaderStopTimeoutMs: 20,
    });
    await registry.start();
    state.leader = false;
    await registry.setLeader(false);
    state.leader = true;
    await registry.setLeader(true);
    assert.equal(
      registry.isRunning('orchestrator'),
      false,
      'not while the old instance may still act'
    );
    stopGate.resolve(undefined);
    await waitUntil(() => registry.isRunning('orchestrator'), {
      what: 'the restart after the late stop',
    });
    assert.deepEqual(log, [
      'start orchestrator',
      'stop orchestrator',
      'start orchestrator',
    ]);
    assert.equal(registry.isStopping('orchestrator'), false);
  });

  it('starts a module once the database is back, after those before it', async () => {
    /** @type {string[]} */
    const log = [];
    const registry = createModuleRegistry({
      modules: [
        recorder(log, 'git', {
          async start() {
            log.push('start git');
            if (log.length < 4) {
              throw new StoreAway(new Error('read ECONNRESET'));
            }
          },
        }),
        recorder(log, 'executor'),
      ],
      ctx: context({ leader: true }),
    });

    await registry.start();

    assert.ok(registry.isRunning('git'));
    // What a failed start left behind goes before the next.
    assert.deepEqual(log, [
      'start git',
      'stop git',
      'start git',
      'stop git',
      'start git',
      'start executor',
    ]);
  });

  for (const why of ['the daemon stops', 'another node leads']) {
    it(`tries to start no module any more once ${why}`, async () => {
      const state = { leader: true };
      let starts = 0;
      const tried = Promise.withResolvers();
      const registry = createModuleRegistry({
        modules: [
          recorder([], 'orchestrator', {
            leaderOnly: true,
            async start() {
              starts += 1;
              tried.resolve(undefined);
              throw new StoreAway(new Error('read ECONNRESET'));
            },
          }),
        ],
        ctx: context(state),
      });
      const starting = registry.start();
      await tried.promise;

      if (why === 'the daemon stops') {
        await registry.stop();
      } else {
        state.leader = false;
        await registry.setLeader(false);
      }
      await starting;

      assert.equal(starts, 1);
      assert.equal(registry.isRunning('orchestrator'), false);
    });
  }

  it('ships a stub for every module so the daemon boots', () => {
    const modules = createDefaultModules();
    assert.deepEqual(
      modules.map(module => module.name),
      [
        'providers',
        'security',
        'auth',
        'mcp',
        'cluster',
        'forwards',
        'git',
        'metrics',
        'alerts',
        'executor',
        'janitor',
        'runners',
        'updates',
        'sources',
        'integrations',
        'messaging',
        'orchestrator',
      ]
    );
    assert.deepEqual(
      modules.filter(module => module.leaderOnly).map(module => module.name),
      ['forwards', 'messaging', 'orchestrator']
    );
  });
});
