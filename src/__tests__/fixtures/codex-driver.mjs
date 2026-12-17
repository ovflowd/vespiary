import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, closeSync, openSync } from 'node:fs';
import {
  chmod,
  copyFile,
  mkdir,
  readdir,
  readFile,
  rm,
} from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { START_MARKER } from '#runners/codex/constants.mjs';

/** @import { ChildProcess } from 'node:child_process' */
/** @import { codexLayout } from '#runners/codex/manifest.mjs' */
/** @import { UnitDriver, UnitState } from '#runners/types.d.ts' */

export const FAKE_CODEX = fileURLToPath(
  import.meta.resolve('#test/fake-codex.mjs')
);

/**
 * The variables of an environment file such as `codex.env` or `mcp.env`.
 *
 * @param {string} path - The file
 * @returns {Promise<Record<string, string>>} Its variables, none when
 * missing
 */
const readEnvFile = async path => {
  const text = await readFile(path, 'utf8').catch(() => '');

  return Object.fromEntries(
    text
      .split('\n')
      .filter(line => line.includes('='))
      .map(line => [
        line.slice(0, line.indexOf('=')),
        line.slice(line.indexOf('=') + 1),
      ])
  );
};

/**
 * Empties a directory, as the reset unit's `find -mindepth 1 -delete`.
 *
 * @param {string} dir - The directory
 * @returns {Promise<void>}
 */
const empty = async dir => {
  const names = await readdir(dir).catch(() => []);

  for (const name of names) {
    await chmod(join(dir, name), 0o700).catch(() => undefined);
    await rm(join(dir, name), { recursive: true, force: true });
  }
};

/**
 * A `UnitDriver` that plays systemd for the Codex units, as the rendered
 * units say: the server runs the fake Codex with `$CODEX_ARGS` from
 * `codex.env`, after copying `config.toml` in and writing the start
 * marker, with its output appended to the log; the pairing oneshot writes
 * to its output file and waits; the sign-in writes to its own; the reset
 * runs `codex logout`, then empties the home and work directory. It
 * records every call.
 *
 * @param {{ layout: ReturnType<typeof codexLayout>,
 * env?: Record<string, string> }} options - The install's paths, and the
 * fake's environment
 * @returns {UnitDriver & { calls: string[], running: Map<string,
 * ChildProcess>, stopAll(): Promise<void> }} The driver
 */
export const createCodexDriver = ({ layout, env = {} }) => {
  /** @type {Map<string, ChildProcess>} */
  const running = new Map();
  /** @type {Set<string>} */
  const failed = new Set();
  /** @type {string[]} */
  const calls = [];

  /**
   * Empties an instance's home and work directory, as the reset unit does
   * after `codex logout`, then lets the unit end.
   *
   * @param {number} n - The instance
   * @param {string} unit - The reset unit, done once they are empty
   * @returns {Promise<void>}
   */
  const emptyInstance = async (n, unit) => {
    await empty(layout.home(n));
    await empty(layout.work(n));
    await mkdir(layout.codexHome(n), { recursive: true, mode: 0o700 });
    running.delete(unit);
  };

  /**
   * Starts the fake Codex for a unit, as systemd would.
   *
   * @param {string} unit - The unit
   * @returns {Promise<ChildProcess>} The process
   */
  const launch = async unit => {
    const [, kind, n] =
      /^(vespiary-codex(?:-pair|-login|-reset)?)@(\d+)\./.exec(unit) ?? [
        null,
        '',
        '0',
      ];
    const home = layout.codexHome(Number(n));
    const config = layout.config(Number(n));
    const unitEnv = {
      PATH: process.env.PATH ?? '',
      HOME: layout.home(Number(n)),
      CODEX_HOME: home,
      ...env,
    };
    let args;
    let out;

    await mkdir(home, { recursive: true });

    if (kind === 'vespiary-codex') {
      const vars = await readEnvFile(join(config, 'codex.env'));
      const mcp = await readEnvFile(join(config, 'mcp.env'));

      await copyFile(join(config, 'config.toml'), join(home, 'config.toml'));
      appendFileSync(layout.log(Number(n)), `${START_MARKER}\n`);
      Object.assign(unitEnv, mcp);
      args = String(vars.CODEX_ARGS ?? '').split(' ');
      out = openSync(layout.log(Number(n)), 'a');
    } else if (kind === 'vespiary-codex-reset') {
      args = ['logout'];
      out = openSync(layout.log(Number(n)), 'a');
    } else if (kind === 'vespiary-codex-pair') {
      args = ['remote-control', 'pair', '--json'];
      out = openSync(layout.pairOut(Number(n)), 'w');
    } else {
      args = ['login', '--device-auth'];
      out = openSync(layout.loginOut(Number(n)), 'w');
    }

    const err = kind === 'vespiary-codex-pair' ? 'ignore' : out;
    const child = spawn(process.execPath, [FAKE_CODEX, ...args], {
      env: unitEnv,
      stdio: ['ignore', out, err],
    });

    closeSync(out);
    running.set(unit, child);
    child.on('exit', code => {
      if (running.get(unit) !== child) {
        return;
      }

      if (code !== 0 && code !== null) {
        running.delete(unit);
        failed.add(unit);
      } else if (kind === 'vespiary-codex-reset') {
        // The reset's later ExecStart lines empty the directories; the
        // unit is active until they have.
        void emptyInstance(Number(n), unit);
      } else {
        running.delete(unit);
      }
    });

    return child;
  };

  /**
   * Ends a unit's process with SIGINT, as `KillSignal=SIGINT` does.
   *
   * @param {string} unit - The unit
   * @returns {Promise<void>}
   */
  const kill = async unit => {
    const child = running.get(unit);

    running.delete(unit);

    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');

      child.kill('SIGINT');
      await exited;
    }
  };

  return {
    calls,
    running,
    async show(units) {
      /** @type {Map<string, UnitState>} */
      const states = new Map();

      for (const unit of units) {
        const child = running.get(unit);
        let activeState = 'inactive';

        if (failed.has(unit)) {
          activeState = 'failed';
        } else if (child) {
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

      const child = await launch(unit);
      const [code] = await once(child, 'exit');

      if (code !== 0) {
        throw new Error(`${unit} failed`);
      }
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
    async stopAll() {
      for (const unit of running.keys()) {
        await kill(unit);
      }
    },
  };
};
