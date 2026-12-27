import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

import { KILL_GRACE_MS, KILL_POLL_MS } from './constants.mjs';

/** @import { ChildProcess } from 'node:child_process' */
/** @import { ExecFileException } from 'node:child_process' */

let leads = false;

/**
 * Gives each command of `runCommand` a process group of its own from now on.
 * The daemon calls it once. Elsewhere commands stay in the caller's group, so
 * that Ctrl-C, a signal to the group and a passphrase prompt reach them.
 * Windows has no process groups.
 *
 * @returns {void}
 */
export const leadGroups = () => {
  leads = process.platform !== 'win32';
};

/**
 * @returns {boolean} True after `leadGroups`
 */
export const isLeadingGroups = () => leads;

/**
 * The group of a command. `exited` is whether its leader has, and `gone`
 * whether no process is left in it.
 *
 * @typedef {{ pid: number, exited: boolean, gone: boolean, ending?: Promise<void> }} Group
 */

/**
 * The groups of the commands under way.
 *
 * @type {Set<Group>}
 */
const running = new Set();

/**
 * @param {number} target - A process, or a group as a negative number
 * @param {NodeJS.Signals | 0} signal - The signal, or 0 to only ask
 * @returns {boolean} Whether a process got it
 */
const signalled = (target, signal) => {
  try {
    process.kill(target, signal);
    return true;
  } catch {
    return false;
  }
};

/**
 * Signals a group while it is the command's. The system gives its id away again
 * once it is empty, and never before: a process that has this id after the
 * leader exited belongs to somebody else.
 *
 * @param {Group} group - The group
 * @param {NodeJS.Signals | 0} signal - The signal, or 0 to only ask
 * @returns {boolean} Whether the group still has a process
 */
const signalGroup = (group, signal) => {
  group.gone ||=
    (group.exited && signalled(group.pid, 0)) || !signalled(-group.pid, signal);

  return !group.gone;
};

/**
 * Asks a group to end, so Git can remove its lock files, then kills what is
 * left.
 *
 * @param {Group} group - The group
 * @returns {Promise<void>}
 */
const askThenKill = async group => {
  const deadline = Date.now() + KILL_GRACE_MS;
  signalGroup(group, 'SIGTERM');

  while (signalGroup(group, 0) && Date.now() < deadline) {
    await sleep(KILL_POLL_MS);
  }

  signalGroup(group, 'SIGKILL');
};

/**
 * @param {Group} group - A group to end, once
 * @returns {Promise<void>} When it has
 */
const endGroup = group => (group.ending ??= askThenKill(group));

/**
 * Ends every command under way. For a daemon that stops where its supervisor
 * would have ended them with the daemon's own group.
 *
 * @returns {Promise<void>} When they have ended
 */
export const endCommands = async () => {
  await Promise.all([...running].map(endGroup));
};

/**
 * What was being ended is killed. On macOS launchd ends the daemon's own group
 * with it, so its commands end too; on Linux its unit lets them finish
 * (`KillMode=process`).
 */
const onExit = () => {
  for (const group of running) {
    if (group.ending) {
      signalGroup(group, 'SIGKILL');
    } else if (process.platform === 'darwin') {
      signalGroup(group, 'SIGTERM');
    }
  }
};

/**
 * @param {ChildProcess} child - The leader of a new group
 * @returns {Group | undefined} The group, under way until `finish`, or nothing
 * when the command did not start
 */
const track = child => {
  // The group of pid 1 as a target, -1, is every process of the user.
  if (!child.pid || child.pid <= 1) {
    return undefined;
  }

  if (running.size === 0) {
    process.on('exit', onExit);
  }

  /** @type {Group} */
  const group = { pid: child.pid, exited: false, gone: false };
  running.add(group);
  child.on('exit', () => {
    group.exited = true;
    signalGroup(group, 0);
  });

  return group;
};

/**
 * @param {Group} group - The group of a command that has ended
 * @returns {Promise<void>} When the rest of it has, if it was told to
 */
const finish = async group => {
  await group.ending;
  running.delete(group);

  if (running.size === 0) {
    process.off('exit', onExit);
  }
};

/**
 * Reads what a child prints, up to `maxBuffer` bytes of each stream.
 *
 * @param {ChildProcess} child - The child
 * @param {{ encoding: BufferEncoding, maxBuffer: number }} limits - How to
 * decode, and how much to keep
 * @param {{ stdout: string, stderr: string }} output - Filled in place
 * @param {(error: Error) => void} onOverflow - Told when a stream is too long
 * @returns {void}
 */
const collect = (child, { encoding, maxBuffer }, output, onOverflow) => {
  for (const name of /** @type {const} */ (['stdout', 'stderr'])) {
    let length = 0;
    child[name]?.setEncoding(encoding).on('data', chunk => {
      const size = Buffer.byteLength(chunk, encoding);
      const room = maxBuffer - length;
      length += size;

      if (size <= room) {
        output[name] += chunk;
        return;
      }

      output[name] += chunk.slice(0, room);
      onOverflow(
        Object.assign(new RangeError(`${name} maxBuffer length exceeded`), {
          code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
        })
      );
    });
  }
};

/**
 * `execFile` for a command that leads a process group, so that its time limit,
 * a cancellation and too much output end all it started. `execFile` cannot
 * start a group; this reports as it does.
 *
 * @param {string} file - The executable
 * @param {string[]} args - Its arguments
 * @param {{ env: NodeJS.ProcessEnv, cwd?: string, timeout: number, encoding: BufferEncoding, maxBuffer: number, windowsHide: boolean, signal?: AbortSignal }} options
 * - As of `execFile`
 * @param {(error: ExecFileException | null, stdout: string, stderr: string) => void} callback
 * - Gets the outcome
 * @returns {ChildProcess} The child
 */
export const execGroup = (file, args, options, callback) => {
  const { env, cwd, timeout, encoding, maxBuffer, signal } = options;
  const child = spawn(file, args, { env, cwd, detached: true });
  const group = track(child);
  const output = { stdout: '', stderr: '' };
  /** @type {ExecFileException | null} */
  let failure = null;
  let killed = false;

  /** Stops reading and ends the group. */
  const stop = () => {
    child.stdout?.destroy();
    child.stderr?.destroy();
    if (group) {
      void endGroup(group);
    }
  };

  collect(child, { encoding, maxBuffer }, output, error => {
    failure = error;
    stop();
  });

  const timer =
    timeout > 0
      ? setTimeout(() => {
          killed = true;
          stop();
        }, timeout)
      : undefined;

  /** Cancels as `execFile` does. */
  const abort = () => {
    failure = Object.assign(new Error('The operation was aborted'), {
      name: 'AbortError',
      code: 'ABORT_ERR',
    });
    stop();
  };

  if (signal?.aborted) {
    process.nextTick(abort);
  } else {
    signal?.addEventListener('abort', abort, { once: true });
  }

  child.on('error', error => {
    failure = error;
    child.stdout?.destroy();
    child.stderr?.destroy();
  });

  child.on('close', async (code, died) => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    if (group) {
      await finish(group);
    }

    if (!failure && (code !== 0 || died !== null)) {
      failure = Object.assign(
        new Error(
          `Command failed: ${[file, ...args].join(' ')}\n${output.stderr}`
        ),
        { code: code ?? undefined, killed, signal: died ?? undefined }
      );
    }

    callback(failure, output.stdout, output.stderr);
  });

  return child;
};
