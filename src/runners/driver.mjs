import { unavailable } from '#core/errors.mjs';
import { commandFailure, minimalEnv, runCommand } from '#core/process.mjs';
import { parseJsonOrNull } from '#core/text.mjs';

import { PROBE_TIMEOUT_MS, SYSTEMCTL_TIMEOUT_MS } from './constants.mjs';

/** @import { CommandResult } from '#core/types.d.ts' */
/** @import { Probe, UnitDriver, UnitState } from './types.d.ts' */

const SHOW_PROPERTIES = 'Id,ActiveState,SubState,MainPID,Result,ExecMainStatus';

/** Split only at the first equals sign, which may also occur in a value.
 * @param {string} block - Properties of one unit
 * @returns {Record<string, string>}
 * The fields reported by systemd, keyed by their property names.
 */
const unitFields = block => {
  /** @type {Record<string, string>} */
  const fields = {};

  for (const line of block.split('\n')) {
    const at = line.indexOf('=');

    if (at > 0) {
      fields[line.slice(0, at)] = line.slice(at + 1).trim();
    }
  }

  return fields;
};
/**
 * Parses `systemctl show` output: blocks of `Key=value` lines, one block per
 * unit, separated by blank lines.
 *
 * @param {string} text - The output
 * @returns {Map<string, UnitState>} The state of each unit, by name
 */
export const parseShow = text => {
  /** @type {Map<string, UnitState>} */
  const states = new Map();

  for (const block of text.split(/\n\s*\n/)) {
    const fields = unitFields(block);

    if (fields.Id) {
      states.set(fields.Id, {
        activeState: fields.ActiveState ?? 'unknown',
        subState: fields.SubState ?? 'unknown',
        mainPid: Number(fields.MainPID ?? 0),
        result: fields.Result ?? 'success',
        exitStatus:
          fields.ExecMainStatus === undefined || fields.ExecMainStatus === ''
            ? null
            : Number(fields.ExecMainStatus),
      });
    }
  }

  return states;
};

/**
 * Drives the runner units through `systemctl`. The polkit rule the install
 * writes lets the daemon's user run exactly these verbs on exactly the
 * installed units; anything else fails as unauthorized.
 *
 * @param {{ env?: NodeJS.ProcessEnv,
 * run?: (command: string, args: string[], options: object)
 * => Promise<CommandResult> }} [options] - The environment and a runner
 * for tests
 * @returns {UnitDriver} The driver
 */
export const createSystemdDriver = (options = {}) => {
  const run = options.run ?? runCommand;
  const env = minimalEnv(options.env ?? process.env);

  /**
   * Runs `systemctl` and throws `E_UNAVAILABLE` when it fails.
   *
   * @param {string[]} args - Its arguments
   * @param {number} [timeoutMs] - How long it may take
   * @returns {Promise<string>} Its stdout
   */
  const systemctl = async (args, timeoutMs = SYSTEMCTL_TIMEOUT_MS) => {
    const result = await run('systemctl', args, { env, timeoutMs });

    if (result.code !== 0) {
      throw unavailable(
        `systemctl ${args.join(' ')}: ${commandFailure(result)}`
      );
    }

    return result.stdout;
  };

  return {
    /**
     * The state of each unit.
     *
     * @param {string[]} units - The units
     * @returns {Promise<Map<string, UnitState>>} Their states, by name
     */
    async show(units) {
      if (units.length === 0) {
        return new Map();
      }

      const text = await systemctl([
        'show',
        `--property=${SHOW_PROPERTIES}`,
        '--',
        ...units,
      ]);

      return parseShow(text);
    },
    /**
     * Starts a unit without waiting for it.
     *
     * @param {string} unit - The unit
     * @returns {Promise<void>}
     */
    async start(unit) {
      await systemctl(['start', '--no-block', '--', unit]);
    },
    /**
     * Starts a oneshot and waits until it has run: systemd returns once its
     * ExecStart exits, and fails when it failed.
     *
     * @param {string} unit - The unit
     * @param {number} timeoutMs - How long it may take
     * @returns {Promise<void>}
     */
    async run(unit, timeoutMs) {
      await systemctl(['start', '--', unit], timeoutMs);
    },
    /**
     * Stops a unit without waiting: a slot stops only once its session ends.
     *
     * @param {string} unit - The unit
     * @returns {Promise<void>}
     */
    async stop(unit) {
      await systemctl(['stop', '--no-block', '--', unit]);
    },
    /**
     * Restarts a unit without waiting for it.
     *
     * @param {string} unit - The unit
     * @returns {Promise<void>}
     */
    async restart(unit) {
      await systemctl(['restart', '--no-block', '--', unit]);
    },
    /**
     * Clears a unit's failed state so it may start again.
     *
     * @param {string} unit - The unit
     * @returns {Promise<void>}
     */
    async resetFailed(unit) {
      await systemctl(['reset-failed', '--', unit]);
    },
    /**
     * Sets limits on a unit until it stops: a GitHub pool's CPU and memory.
     *
     * @param {string} unit - The unit
     * @param {string[]} properties - `Key=value` pairs
     * @returns {Promise<void>}
     */
    async setProperties(unit, properties) {
      await systemctl(['set-property', '--runtime', '--', unit, ...properties]);
    },
  };
};

/**
 * Asks a vendor process for `/healthz` on loopback. It answers only once it
 * has registered, so no answer while the unit is active means starting or
 * stuck.
 *
 * @param {number} port - The health port
 * @param {number} [timeoutMs] - How long to wait
 * @returns {Promise<Probe>} The answer, or why there was none
 */
export const probeHealth = async (port, timeoutMs = PROBE_TIMEOUT_MS) => {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/healthz`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    const body = parseJsonOrNull(text);

    const valid = body !== null && typeof body === 'object';

    return {
      ok: response.ok,
      body: valid ? body : null,
      error: response.ok ? null : `HTTP ${response.status}`,
    };
  } catch (error) {
    return {
      ok: false,
      body: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
};
