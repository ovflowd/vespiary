import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { writeJsonAtomic } from '#core/atomic-write.mjs';
import { EXIT_CANNOT_START } from '#core/constants.mjs';
import { ownCommand } from '#core/umask.mjs';
import { LAUNCHER_PATH } from '#orchestrator/launch.mjs';
import { createTmux, createTmuxRunner } from '#orchestrator/tmux/client.mjs';

import {
  LOGIN_OUTPUT_MAX_CHARS,
  LOGIN_STOP_GRACE_MS,
  LOGIN_TMUX_HEIGHT,
  LOGIN_TMUX_LINES,
  LOGIN_TMUX_SOCKET,
  LOGIN_TMUX_WIDTH,
} from './constants.mjs';
import { stripTerminalStrings } from './login-output.mjs';

/** @import { Tmux } from '#orchestrator/types.d.ts' */
/**
 * @import {
 *   LoginTerminal,
 *   LoginTerminalFactory,
 *   LoginTerminalOptions,
 * } from './types.d.ts'
 */

/**
 * Stop the launcher and its native CLI even if the launcher exits first.
 *
 * @param {number} pid - The login process group leader
 * @returns {Promise<void>}
 */
const stopGroup = async pid => {
  /**
   * @param {NodeJS.Signals | 0} signal - Signal for the whole login group
   * @returns {boolean} Whether the process group was signaled successfully.
   */
  const signalGroup = signal => {
    try {
      return process.kill(-pid, signal);
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ESRCH') {
        return false;
      }
      throw error;
    }
  };
  // The launcher can exit first. Its native child may even have closed
  // the pipes, so probe the group throughout the grace period.
  if (signalGroup('SIGTERM')) {
    const deadline = Date.now() + LOGIN_STOP_GRACE_MS;
    while (signalGroup(0)) {
      if (Date.now() >= deadline) {
        signalGroup('SIGKILL');
        // An orphan with no inherited pipes need not delay the launcher's
        // close event. Allow it to exit, but don't wait forever on zombies.
        const killed = Date.now() + LOGIN_STOP_GRACE_MS;
        while (signalGroup(0) && Date.now() < killed) {
          await sleep(25);
        }
        break;
      }
      await sleep(25);
    }
  }
};

/**
 * Keep UTF-8 state per pipe so raw C1 controls survive decoding.
 * @returns {(chunk: Buffer, limit: number) => string} Bounded terminal text
 */
const terminalDecoder = () => {
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  let pending = false;
  return (chunk, limit) => {
    let part = '';
    for (let i = 0; i < chunk.length && part.length < limit; i++) {
      const byte = chunk[i];
      // C1 bytes can also be continuation bytes in valid UTF-8.
      // A standalone raw CSI has no trustworthy visible payload.
      let char;
      if (!pending && byte >= 0x80 && byte <= 0x9f) {
        char = byte === 0x9b ? '\ufffd' : String.fromCharCode(byte);
      } else if (!pending && byte < 0x80) {
        char = String.fromCharCode(byte);
      } else {
        char = decoder.decode(chunk.subarray(i, i + 1), { stream: true });
        pending = char === '';
      }
      part += char;
    }
    return part.slice(0, limit);
  };
};

/**
 * Runs a sign-in's CLI on pipes, for CLIs that print their link and code
 * without needing a terminal (device flows). The output is kept up to a
 * bound; the start of it holds the link and the code.
 *
 * @param {LoginTerminalOptions} options - The program, its environment and
 * working directory
 * @returns {Promise<LoginTerminal>} The running program
 */
export const startPipeTerminal = async options => {
  const child = spawn(...ownCommand(options.command, options.args), {
    cwd: options.cwd,
    env: options.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: true,
    windowsHide: true,
  });
  const closed = new Promise(resolve => child.once('close', resolve));
  let output = '';
  /** @type {{ code: number | null } | null} */
  let exited = null;
  let remaining = LOGIN_OUTPUT_MAX_CHARS;
  for (const pipe of [child.stdout, child.stderr]) {
    const strip = stripTerminalStrings();
    const decode = terminalDecoder();
    pipe.on('data', (/** @type {Buffer} */ chunk) => {
      const part = decode(chunk, remaining);
      remaining -= part.length;
      output += strip(part);
    });
  }
  // The write callback reports failures without exposing the login code.
  child.stdin.on('error', () => {});
  child.on('exit', code => {
    exited = { code };
  });
  child.on('error', error => {
    exited = {
      code:
        /** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT'
          ? EXIT_CANNOT_START
          : null,
    };
  });

  return {
    /**
     * What the program printed so far.
     *
     * @returns {Promise<string>} The output
     */
    read: async () => output,

    /**
     * Writes a line to the program's stdin.
     *
     * @param {string} text - The line
     * @returns {Promise<void>}
     */
    async writeLine(text) {
      const error = await new Promise(resolve => {
        child.stdin.write(`${text}\n`, resolve);
      });
      if (error) {
        throw new Error('login input delivery failed');
      }
    },

    /**
     * How the program exited.
     *
     * @returns {Promise<{ code: number | null } | null>} Null while it runs
     */
    exit: async () => exited,

    /**
     * Ends the program: SIGTERM, then SIGKILL after a grace period.
     *
     * @returns {Promise<void>}
     */
    async stop() {
      const { pid } = child;
      if (!pid) {
        return;
      }
      await stopGroup(pid);
      await closed;
    },
  };
};

/**
 * Runs a sign-in's CLI in a tmux session of its own, for CLIs whose prompt is
 * a TUI. The session lives on its own socket, apart from the orchestrator's;
 * the environment reaches the CLI through the orchestrator's launcher, in a
 * 0600 file deleted on read, so it shows in no command line and not in the
 * tmux server's environment. A pasted code goes in through a tmux buffer
 * loaded from stdin, never as a command-line argument.
 *
 * @param {LoginTerminalOptions} options - The program, its environment and
 * working directory
 * @param {{ runDir: string, tmux?: Tmux, nodePath?: string }} deps - Where the
 * environment file goes, and test seams
 * @returns {Promise<LoginTerminal>} The running program
 */
export const startTmuxTerminal = async (options, deps) => {
  const tmux =
    deps.tmux ??
    createTmux({ socket: LOGIN_TMUX_SOCKET, session: options.name });
  const envFile = join(
    deps.runDir,
    `login-${randomBytes(8).toString('hex')}.env.json`
  );
  await writeJsonAtomic(envFile, options.env, { mode: 0o600 });
  await tmux.killSession();

  try {
    await tmux.newSession({
      cwd: options.cwd,
      argv: [
        deps.nodePath ?? process.execPath,
        LAUNCHER_PATH,
        envFile,
        options.command,
        ...options.args,
      ],
      width: LOGIN_TMUX_WIDTH,
      height: LOGIN_TMUX_HEIGHT,
    });
  } catch (error) {
    await unlink(envFile).catch(() => {});
    throw error;
  }

  return {
    /**
     * The pane's text and history.
     *
     * @returns {Promise<string>} The output
     */
    read: () => tmux.capture({ lines: LOGIN_TMUX_LINES }),

    /**
     * Pastes the line and presses Enter.
     *
     * @param {string} text - The line
     * @returns {Promise<void>}
     */
    async writeLine(text) {
      await tmux.pasteText(text);
      await tmux.sendKeys('Enter');
    },

    /**
     * The program's exit, from the pane tmux keeps after it ends.
     *
     * @returns {Promise<{ code: number | null } | null>} Null while it runs
     */
    async exit() {
      const state = await tmux.paneState();

      if (!state) {
        return { code: null };
      }

      return state.dead ? { code: state.exitStatus } : null;
    },

    /**
     * Ends the session and the program in it.
     *
     * @returns {Promise<void>}
     */
    stop: () => tmux.killSession(),
  };
};

/**
 * Ends sign-ins a previous daemon left behind: the unit stops only the daemon
 * itself (KillMode=process), so after a crash their tmux server, a CLI
 * waiting at its prompt with no end time, would run on. Nothing else uses
 * this socket.
 *
 * @param {{ run?: (args: string[]) => Promise<string> }} [deps] - Test seam
 * @returns {Promise<void>}
 */
export const clearStaleLogins = async (deps = {}) => {
  const run = deps.run ?? createTmuxRunner({ socket: LOGIN_TMUX_SOCKET });

  try {
    await run(['kill-server']);
  } catch {
    // No server was running, or tmux is not installed.
  }
};

/**
 * The terminal a flow runs in: tmux when the CLI needs a terminal, pipes
 * otherwise.
 *
 * @param {{ runDir: string }} deps - Where tmux sign-ins keep their
 * environment file
 * @returns {LoginTerminalFactory} Starts a sign-in's CLI
 */
export const createLoginTerminals = deps => options =>
  options.tty ? startTmuxTerminal(options, deps) : startPipeTerminal(options);
