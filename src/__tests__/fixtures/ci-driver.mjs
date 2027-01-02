import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { eventsDir } from '#runners/github/jobs.mjs';
import { runnerLayout } from '#runners/manifest.mjs';

/** @import { ChildProcess } from 'node:child_process' */
/** @import { RunnerManifest, UnitDriver, UnitState } from '#runners/types.d.ts' */

export const FAKE_GH_RUNNER = fileURLToPath(
  import.meta.resolve('#test/fake-gh-runner.mjs')
);

/**
 * Reads a systemd environment file: `KEY=value` lines.
 *
 * @param {string} text - The file
 * @returns {Record<string, string>} The variables
 */
const parseEnvFile = text =>
  Object.fromEntries(
    text
      .split('\n')
      .filter(line => line.includes('='))
      .map(line => [
        line.slice(0, line.indexOf('=')),
        line.slice(line.indexOf('=') + 1),
      ])
  );

/**
 * The slot of a unit name.
 *
 * @param {string} unit - The unit
 * @returns {number} The slot
 */
const slotOf = unit => Number(/@(\d+)\.service$/.exec(unit)?.[1]);

/**
 * The state systemd would show for a slot's unit.
 *
 * @param {boolean} alive - Whether its process runs
 * @param {{ failed: boolean } | undefined} end - How it last ended
 * @returns {string} The active state
 */
const activeOf = (alive, end) => {
  if (alive) {
    return 'active';
  }

  return end?.failed ? 'failed' : 'inactive';
};

/**
 * A `UnitDriver` for `vespiary-ci@<n>.service` that does what systemd and
 * the unit would: reads the slot's environment file, runs the fake runner
 * with it (never in argv), deletes the file once started (ExecStartPost),
 * and on exit records the cleanup outcome root would (ExecStopPost) and the
 * exit status. Tests make a slot's cleanup fail.
 *
 * @param {{ manifest: RunnerManifest, dir: string, now: () => number }}
 * options - The install, a directory for control files, and the clock the
 * cleanup stamps its outcome with
 * @returns {UnitDriver & { calls: string[], failCleanup: Set<number>,
 * missingCleanup: Set<number>, running: Map<number, ChildProcess>,
 * exited(n: number): Promise<void>,
 * stopAll(): Promise<void> }} The driver
 */
export const createCiDriver = ({ manifest, dir, now }) => {
  const layout = runnerLayout(manifest);
  /** @type {Map<number, ChildProcess>} */
  const running = new Map();
  /** @type {Map<number, { exitStatus: number, failed: boolean }>} */
  const ended = new Map();
  /** @type {Map<number, Promise<void>>} */
  const exits = new Map();
  /** @type {string[]} */
  const calls = [];
  /** @type {Set<number>} */
  const failCleanup = new Set();
  /** @type {Set<number>} */
  const missingCleanup = new Set();

  /**
   * What ExecStopPost=+slot-cleanup records.
   *
   * @param {number} n - The slot
   * @returns {Promise<boolean>} Whether it failed
   */
  const cleanup = async n => {
    if (missingCleanup.has(n)) {
      return true;
    }

    const failed = failCleanup.has(n);
    const path = layout.ciState(n);

    await mkdir(dirname(path), { recursive: true });
    await writeFile(
      `${path}.tmp`,
      `${failed ? 'failed' : 'ok'} ${Math.floor(now() / 1000)}${failed ? ' docker' : ''}\n`
    );

    await rename(`${path}.tmp`, path);

    return failed;
  };

  return {
    calls,
    failCleanup,
    missingCleanup,
    running,
    async show(units) {
      /** @type {Map<string, UnitState>} */
      const states = new Map();

      for (const unit of units) {
        const n = slotOf(unit);
        const alive = running.has(n);
        const end = ended.get(n);
        const activeState = activeOf(alive, end);

        states.set(unit, {
          activeState,
          subState: alive ? 'running' : 'dead',
          mainPid: running.get(n)?.pid ?? 0,
          result: end?.failed ? 'exit-code' : 'success',
          exitStatus: alive ? null : (end?.exitStatus ?? null),
        });
      }

      return states;
    },
    async start(unit) {
      calls.push(`start ${unit}`);

      const n = slotOf(unit);
      const file = layout.ciEnv(n);
      const text = await readFile(file, 'utf8');
      if (!text) {
        await rm(file);
        await cleanup(n);
        ended.set(n, { failed: true, exitStatus: 1 });
        return;
      }

      const env = parseEnvFile(text);
      const events = eventsDir(layout.root, n);

      await mkdir(events, { recursive: true });

      const child = spawn(process.execPath, [FAKE_GH_RUNNER], {
        env: {
          PATH: process.env.PATH ?? '',
          ...env,
          FAKE_GH_DIR: dir,
          VESPIARY_CI_EVENTS: events,
        },
        stdio: 'ignore',
      });

      ended.delete(n);
      running.set(n, child);
      exits.set(
        n,
        (async () => {
          const exited = await once(child, 'exit');
          const [code] = exited;
          const failed = await cleanup(n);

          running.delete(n);
          ended.set(n, {
            exitStatus: Number(code ?? 0),
            failed: failed || code !== 0,
          });
        })()
      );
      await rm(file, { force: true });
    },
    async stop(unit) {
      calls.push(`stop ${unit}`);

      const n = slotOf(unit);
      const child = running.get(n);

      if (child) {
        child.kill('SIGTERM');
        await exits.get(n);
      }
    },
    async run(unit) {
      calls.push(`run ${unit}`);
    },
    async restart(unit) {
      calls.push(`restart ${unit}`);
    },
    async resetFailed(unit) {
      calls.push(`reset-failed ${unit}`);
      ended.delete(slotOf(unit));
    },
    async setProperties(unit, properties) {
      calls.push(`set-property ${unit} ${properties.join(' ')}`);
    },
    async exited(n) {
      await exits.get(n);
    },
    async stopAll() {
      for (const [n, child] of running) {
        child.kill('SIGKILL');
        await exits.get(n);
      }
    },
  };
};
