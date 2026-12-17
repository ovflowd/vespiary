import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

import { probeHealth } from '#runners/driver.mjs';

import { waitUntil } from './wait.mjs';

/** @import { ChildProcess } from 'node:child_process' */
/** @import { UnitDriver, UnitState } from '#runners/types.d.ts' */

export const FAKE_RUNNER = fileURLToPath(
  import.meta.resolve('#test/fake-runner.mjs')
);

/**
 * A `UnitDriver` that runs the fake runner as a detached process per unit,
 * so the reconciler's probes reach a real `/healthz`. It records every call.
 *
 * @param {{ ports: Record<string, number>, env?: Record<string, string> }}
 * options - The health port of each unit, and the fake runner's environment
 * @returns {UnitDriver & { calls: string[], failed: Set<string>,
 * fail(unit: string): Promise<void>, stopAll(): Promise<void> }} The driver
 */
export const createFakeDriver = options => {
  /** @type {Map<string, ChildProcess>} */
  const running = new Map();
  /** @type {string[]} */
  const calls = [];
  /** @type {Set<string>} */
  const failed = new Set();

  /**
   * Ends a unit's process and waits for it.
   *
   * @param {string} unit - The unit
   * @returns {Promise<void>}
   */
  const kill = async unit => {
    const child = running.get(unit);

    running.delete(unit);

    if (child && child.exitCode === null) {
      const exited = once(child, 'exit');

      child.kill('SIGTERM');
      await exited;
    }
  };

  /**
   * Starts a unit's fake runner and waits until it answers.
   *
   * @param {string} unit - The unit
   * @returns {Promise<void>}
   */
  const launch = async unit => {
    const port = options.ports[unit];

    if (port === undefined) {
      throw new Error(`no port for ${unit}`);
    }

    const child = spawn(
      process.execPath,
      [FAKE_RUNNER, '--health-port', String(port)],
      { env: { PATH: process.env.PATH ?? '', ...options.env }, stdio: 'ignore' }
    );

    running.set(unit, child);
    await waitUntil(
      async () => {
        const probe = await probeHealth(port, 200);

        return probe.ok;
      },
      { what: `${unit} to answer` }
    );
  };

  return {
    calls,
    failed,
    async show(units) {
      /** @type {Map<string, UnitState>} */
      const states = new Map();

      for (const unit of units) {
        const child = running.get(unit);
        let activeState = 'inactive';

        if (failed.has(unit)) {
          activeState = 'failed';
        } else if (child && child.exitCode === null) {
          activeState = 'active';
        }

        states.set(unit, {
          activeState,
          subState: activeState === 'active' ? 'running' : 'dead',
          mainPid: child?.pid ?? 0,
          result: failed.has(unit) ? 'exit-code' : 'success',
        });
      }

      return states;
    },
    async start(unit) {
      calls.push(`start ${unit}`);
      await launch(unit);
    },
    async run(unit) {
      calls.push(`run ${unit}`);
    },
    async stop(unit) {
      calls.push(`stop ${unit}`);
      await kill(unit);
    },
    async restart(unit) {
      calls.push(`restart ${unit}`);
      await kill(unit);
      await launch(unit);
    },
    async resetFailed(unit) {
      calls.push(`reset-failed ${unit}`);
      failed.delete(unit);
    },
    async fail(unit) {
      await kill(unit);
      failed.add(unit);
    },
    async stopAll() {
      for (const unit of running.keys()) {
        await kill(unit);
      }
    },
  };
};
