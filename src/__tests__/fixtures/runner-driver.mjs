import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

import { probeHealth } from '#runners/driver.mjs';

import { WAIT_TIMEOUT_MS } from './constants.mjs';

/** @import { ChildProcess } from 'node:child_process' */
/** @import { Probe, UnitDriver, UnitState } from '#runners/types.d.ts' */

export const FAKE_RUNNER = fileURLToPath(
  import.meta.resolve('#test/fake-runner.mjs')
);

/**
 * Waits for a fake runner to say which port it listens on, and fails at once
 * with its error output when it exits first.
 *
 * @param {ChildProcess} child - The fake runner, with an IPC channel
 * @param {string} unit - The unit, for the error
 * @returns {Promise<number>} The port
 */
const listeningPort = (child, unit) => {
  /** @type {PromiseWithResolvers<number>} */
  const { promise, resolve, reject } = Promise.withResolvers();
  let output = '';

  /**
   * Stops waiting and settles with the outcome.
   *
   * @param {number | Error} outcome - The port, or why the runner did not
   * listen
   * @returns {void}
   */
  const finish = outcome => {
    clearTimeout(timer);

    if (outcome instanceof Error) {
      reject(outcome);
    } else {
      resolve(outcome);
    }
  };

  const timer = setTimeout(
    finish,
    WAIT_TIMEOUT_MS,
    new Error(`${unit} did not listen in ${WAIT_TIMEOUT_MS} ms`)
  );

  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', chunk => {
    output += chunk;
  });
  child.once('error', finish);
  child.once('message', (/** @type {{ port: number }} */ message) =>
    finish(message.port)
  );
  child.once('close', code =>
    finish(
      new Error(`${unit} exited with ${code} before it listened: ${output}`)
    )
  );

  return promise;
};

/**
 * A `UnitDriver` that runs the fake runner as a process per unit, so the
 * reconciler's probes reach a real `/healthz`. Each runner listens on a port
 * the kernel picks, which `probe` maps the unit's port in the manifest to:
 * binding the manifest's port itself fails whenever another socket on the
 * machine holds it, such as a client connection's ephemeral port. It records
 * every call.
 *
 * @param {{ ports: Record<string, number>, env?: Record<string, string> }}
 * options - The health port of each unit in the manifest, and the fake
 * runner's environment
 * @returns {UnitDriver & { calls: string[], failed: Set<string>,
 * fail(unit: string): Promise<void>, stopAll(): Promise<void>,
 * probe(port: number, timeoutMs: number): Promise<Probe> }} The driver
 */
export const createFakeDriver = options => {
  /** @type {Map<string, ChildProcess>} */
  const running = new Map();
  /** @type {string[]} */
  const calls = [];
  /** @type {Set<string>} */
  const failed = new Set();
  /** @type {Map<number, number>} */
  const listening = new Map();

  /**
   * Ends a unit's process and waits for it.
   *
   * @param {string} unit - The unit
   * @returns {Promise<void>}
   */
  const kill = async unit => {
    const child = running.get(unit);

    running.delete(unit);
    listening.delete(options.ports[unit] ?? 0);

    if (child && child.exitCode === null) {
      const exited = once(child, 'exit');

      child.kill('SIGTERM');
      await exited;
    }
  };

  /**
   * Starts a unit's fake runner and waits until it listens.
   *
   * @param {string} unit - The unit
   * @returns {Promise<void>}
   */
  const launch = async unit => {
    const port = options.ports[unit];

    if (port === undefined) {
      throw new Error(`no port for ${unit}`);
    }

    const child = spawn(process.execPath, [FAKE_RUNNER, '--health-port', '0'], {
      env: { PATH: process.env.PATH ?? '', ...options.env },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });

    running.set(unit, child);

    const served = await listeningPort(child, unit);

    child.disconnect();
    listening.set(port, served);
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
    async probe(port, timeoutMs) {
      const served = listening.get(port);

      if (served === undefined) {
        return { ok: false, body: null, error: 'not running' };
      }

      const probe = await probeHealth(served, timeoutMs);

      return probe;
    },
  };
};
