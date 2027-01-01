import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { it } from 'node:test';

import { isProcessAlive } from '#core/proc.mjs';
import { LEADER_STOP_TIMEOUT_MS, STOP_TIMEOUT_MS } from '#src/constants.mjs';
import { createModuleRegistry } from '#src/modules.mjs';
import { SYSTEM_PATH } from '#test/constants.mjs';
import { waitUntil } from '#test/wait.mjs';

import { KILL_GRACE_MS, OUTPUT_GRACE_MS } from '../constants.mjs';
import { createOrchestratorModule } from '../index.mjs';
import { headlessSessionKey } from '../wake-events.mjs';
import {
  createFakeProvider,
  createFakeTmux,
  createHarness,
} from './fixtures/fakes.mjs';
import { cliWithCommand, commandPid } from './fixtures/leftover.mjs';

/** @import { TestContext } from 'node:test' */
/** @import { TestServices } from '../../__tests__/fixtures/types.d.ts' */
/** @import { ModuleContext } from '../../types.d.ts' */
/** @import { Orchestrator } from '../controller.mjs' */

/**
 * Runs a headless turn in each orchestrator, with a command that only SIGKILL
 * ends, under the registry and the time limits the daemon uses.
 *
 * @param {TestContext} t
 * @param {string[]} [others] - Orchestrators besides `main`
 * @returns {Promise<{ h: TestServices & { ctx: Omit<ModuleContext, 'config'> & { config: any; }; tmux: ReturnType<typeof createFakeTmux>; provider: ReturnType<typeof createFakeProvider>; leader: { value: boolean; }; orchestrator: Orchestrator; countOf: (type: string) => number; close: () => Promise<void>; }; module: ReturnType<typeof createOrchestratorModule>; registry: ReturnType<typeof createModuleRegistry>; turns: { command: Promise<number>; exitedAt: number; }[]; left(): Promise<{ stopping: boolean; sessions: any[]; alive: boolean[]; inputTokens: number; }>; }>} The services and what was started.
 */
const runTurns = async (t, others = []) => {
  const h = await createHarness();
  t.after(() => h.close());
  await h.services.settings.update('orchestrator', {
    mode: 'headless',
    instances: others.map(id => ({ id, provider: 'claude', mode: 'headless' })),
  });
  const provider = createFakeProvider({
    interactive: false,
    headlessScript: cliWithCommand(),
  });
  /** @type {{ command: Promise<number>, exitedAt: number }[]} */
  const turns = [];
  const module = createOrchestratorModule({
    createTmux: () => createFakeTmux(),
    getProvider: () => provider,
    spawn(command, args, options) {
      const child = spawn(command, args, options);
      const turn = { command: commandPid(child), exitedAt: 0 };
      child.once('exit', () => {
        turn.exitedAt = Date.now();
      });
      turns.push(turn);
      return child;
    },
    tickMs: 0,
    env: { PATH: SYSTEM_PATH, HOME: '/home/test' },
  });
  const registry = createModuleRegistry({ modules: [module], ctx: h.ctx });
  await registry.start();
  const controllers = module.fleet()?.all() ?? [];
  for (const controller of controllers) {
    await controller.tick();
  }
  await waitUntil(() => turns.length === controllers.length, {
    what: 'every CLI to start',
  });
  const pids = await Promise.all(turns.map(turn => turn.command));
  t.after(async () => {
    for (const pid of pids) {
      const alive = await isProcessAlive(pid, null);
      if (alive) {
        process.kill(pid, 'SIGKILL');
      }
    }
  });

  return {
    h,
    module,
    registry,
    turns,
    /**
     * What each turn left when its module's stop returned.
     * @returns {Promise<{ stopping: boolean; sessions: any[]; alive: boolean[]; inputTokens: number; }>} The state each turn left behind.
     */
    async left() {
      const sessions = [];
      for (const { runtime } of controllers) {
        const saved = await runtime.kvGet(
          headlessSessionKey(runtime, 'claude')
        );
        sessions.push(saved?.id);
      }
      const alive = await Promise.all(
        pids.map(pid => isProcessAlive(pid, null))
      );
      const usage = await h.services.usage.summary({ by: 'role' });
      return {
        stopping: registry.isStopping('orchestrator'),
        sessions,
        alive,
        inputTokens: usage[0]?.inputTokens,
      };
    },
  };
};

it('ends a stopped turn inside the time a module gets to stop', () => {
  const slowest = KILL_GRACE_MS + OUTPUT_GRACE_MS;
  assert.ok(slowest < LEADER_STOP_TIMEOUT_MS);
  assert.ok(slowest < STOP_TIMEOUT_MS);
});

it(
  'saves the session and usage of a turn it had to kill in a daemon shutdown',
  { timeout: 30_000 },
  async t => {
    const { registry, left } = await runTurns(t);
    await registry.stop();
    // The daemon closes the store next.
    const result = await left();
    assert.deepEqual(result, {
      stopping: false,
      sessions: ['sess-1'],
      alive: [false],
      inputTokens: 10,
    });
  }
);

it(
  'stops every orchestrator at once when leadership is lost',
  { timeout: 30_000 },
  async t => {
    const { h, registry, turns, left } = await runTurns(t, ['second']);
    h.leader.value = false;
    await registry.setLeader(false);
    const result = await left();
    assert.deepEqual(result, {
      stopping: false,
      sessions: ['sess-1', 'sess-1'],
      alive: [false, false],
      inputTokens: 20,
    });
    const [first, second] = turns.map(turn => turn.exitedAt);
    assert.ok(Math.abs(first - second) < 1000, 'both were told together');
  }
);

it(
  'saves every session when the daemon shuts down while it removes an orchestrator',
  { timeout: 30_000 },
  async t => {
    const { h, module, registry, left } = await runTurns(t, ['second']);
    await h.services.settings.update('orchestrator', { instances: [] });
    await waitUntil(() => module.fleet()?.get('second') === null, {
      what: 'the removal of second',
    });
    await registry.stop();
    const result = await left();
    assert.deepEqual(result, {
      stopping: false,
      sessions: ['sess-1', 'sess-1'],
      alive: [false, false],
      inputTokens: 20,
    });
  }
);
