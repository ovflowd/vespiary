import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { pathExists } from '#core/file-entry.mjs';

import { STOP_POLL_MS } from './constants.mjs';
import { NO_DEBUG_SIGNAL } from './debug-signal.mjs';

/** @import { ChildProcess, SpawnOptions } from 'node:child_process' */
/** @import { ChildExit, Supervisor } from './types.d.ts' */

const STOP_SIGNALS = /** @type {const} */ (['SIGTERM', 'SIGINT', 'SIGHUP']);

/**
 * How a child failed to start.
 *
 * @param {unknown} error - The spawn error
 * @returns {ChildExit} An exit without code or signal
 */
const spawnFailure = error => ({
  code: null,
  signal: null,
  errorCode: /** @type {NodeJS.ErrnoException} */ (error).code,
  spawnError: /** @type {Error} */ (error).message,
});

/**
 * Waits for a spawned child to end.
 *
 * @param {ChildProcess} child - The child
 * @returns {Promise<ChildExit>} Its exit code and signal, or why it could not
 * start
 */
const waitForExit = async child => {
  try {
    const [code, signal] = await once(child, 'close');

    return { code, signal, spawnError: null };
  } catch (error) {
    return spawnFailure(error);
  }
};

/**
 * Keeps agent environment variables out of the supervising Node process, and
 * its debugger closed.
 *
 * @param {SpawnOptions & { privateFiles?: boolean }} spawnOptions - Working directory and streams
 * @returns {ChildProcess} The detached group leader
 */
const startLeader = spawnOptions => {
  const leader = fileURLToPath(new URL('./group-leader.mjs', import.meta.url));
  const stdio = Array.isArray(spawnOptions.stdio) ? spawnOptions.stdio : [];
  const args = [NO_DEBUG_SIGNAL, leader];
  if (spawnOptions.privateFiles) {
    args.push('--private-files');
  }
  return spawn(process.execPath, args, {
    cwd: spawnOptions.cwd,
    env: {},
    detached: true,
    stdio: [...stdio, 'ipc'],
  });
};

/**
 * Sends launch details over the private channel and collects command status.
 *
 * @param {ChildProcess} leader - Detached wrapper child
 * @param {string} command - Executable
 * @param {string[]} args - Arguments
 * @param {NodeJS.ProcessEnv | undefined} env - Command environment
 * @returns {Promise<ChildExit>} Command or supervisor failure
 */
const runLeader = async (leader, command, args, env) => {
  /** @type {ChildExit | undefined} */
  let result;
  leader.once('message', message => {
    result = /** @type {ChildExit} */ (message);
    // File descriptors and ignored streams have no pipe to drain.
    let pending = 0;
    /** Releases the leader once both output pipes have closed. */
    const release = () => {
      if (pending === 0 && leader.connected) {
        leader.send('release', () => {});
      }
    };
    for (const stream of [leader.stdout, leader.stderr]) {
      if (stream && !stream.closed) {
        pending++;
        stream.once('close', () => {
          pending--;
          release();
        });
      }
    }
    release();
  });
  leader.send({ command, args, env }, () => {});
  const exit = await waitForExit(leader);
  return result ?? exit;
};

/**
 * Use the private channel to tell the leader to kill its own group.
 *
 * @param {ChildProcess | null} leader - The current group leader
 */
const killLeader = leader => {
  if (leader?.connected) {
    leader.send('SIGKILL', () => {});
  }
};

/**
 * A signal to the wrapper's group also ends a command of the wrapper's own, and
 * that end can be seen before the signal is heard. The loop polls for signals
 * between the two immediates.
 *
 * @param {() => Supervisor['reason']} read - The reason as it stands
 * @returns {Promise<Supervisor['reason']>} The reason after that
 */
const settledReason = async read => {
  await setImmediate();
  await setImmediate();

  return read();
};

/**
 * Runs the wrapper's children one at a time, each in its own process group, and
 * stops the current one when the job is cancelled (a signal to the wrapper, or
 * the daemon's stop file) or times out: SIGTERM to its group, SIGKILL after the
 * grace. Disposing it removes the signal handlers and timers.
 *
 * @param {{ cancelGraceMs: number, stopFile: string }} options - The grace
 * before SIGKILL and the stop file to poll
 * @returns {Supervisor} The supervisor
 */
export const createSupervisor = ({ cancelGraceMs, stopFile }) => {
  /** @type {Supervisor['reason']} */
  let reason = 'exit';
  /** @type {ChildProcess | null} */
  let current = null;
  /** @type {NodeJS.Timeout | undefined} */
  let killTimer;

  /**
   * Stops the current child and every one after it, once.
   *
   * @param {'timeout' | 'cancelled'} why - Why the job stops
   */
  const stop = why => {
    if (reason !== 'exit') {
      return;
    }

    reason = why;
    const leader = current;
    if (!leader?.connected) {
      return;
    }

    leader.send('SIGTERM', () => {});
    killTimer = setTimeout(() => killLeader(leader), cancelGraceMs);
  };

  /**
   * Cancels the job: the wrapper was signalled.
   * @returns {void}
   */
  const onSignal = () => stop('cancelled');
  for (const signal of STOP_SIGNALS) {
    process.on(signal, onSignal);
  }

  /** Cancels the job once the daemon left a stop request. */
  const pollStopFile = async () => {
    const requested = await pathExists(stopFile);
    if (requested) {
      stop('cancelled');
    }
  };
  const stopPoll = setInterval(pollStopFile, STOP_POLL_MS);

  return {
    /**
     * Why the children stopped: `exit` while nobody stopped them.
     *
     * @returns {Supervisor['reason']} The reason
     */
    get reason() {
      return reason;
    },

    /** @returns {Promise<Supervisor['reason']>} The reason, once heard */
    settled: () => settledReason(() => reason),

    stop,

    /** SIGKILLs the current child's group at once. */
    kill() {
      killLeader(current);
    },

    /**
     * Runs a child to its end.
     *
     * @param {string} command - The executable
     * @param {string[]} args - Its arguments
     * @param {SpawnOptions & { privateFiles?: boolean }} spawnOptions - Its working directory, environment
     * and stdio
     * @param {(child: ChildProcess) => void} [onStart] - Called once it is
     * spawned
     * @returns {Promise<ChildExit>} How it ended, or why it could not start
     */
    async run(command, args, spawnOptions, onStart) {
      try {
        if (reason !== 'exit') {
          return { code: null, signal: 'SIGTERM', spawnError: null };
        }
        current = startLeader(spawnOptions);
      } catch (error) {
        return spawnFailure(error);
      }

      onStart?.(current);
      const exit = await runLeader(current, command, args, spawnOptions.env);
      current = null;

      return exit;
    },

    /** Removes the signal handlers and stops the timers. */
    [Symbol.dispose]() {
      clearTimeout(killTimer);
      clearInterval(stopPoll);

      for (const signal of STOP_SIGNALS) {
        process.off(signal, onSignal);
      }
    },
  };
};
