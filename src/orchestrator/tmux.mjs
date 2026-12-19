import { commandFailure, minimalEnv, runCommand } from '#core/process.mjs';
import { processStartTime } from '#executor/proc.mjs';

import {
  PANE_LINES,
  TMUX_HEIGHT,
  TMUX_PASTE_BUFFER,
  TMUX_SESSION,
  TMUX_SOCKET,
  TMUX_TIMEOUT_MS,
  TMUX_WIDTH,
} from './constants.mjs';

/** @import { PaneState, Tmux, TmuxRunner } from './types.d.ts' */

/**
 * The real runner. tmux forks its server from the first client, and the
 * server's environment becomes the base of every pane, so clients get an
 * explicit minimal environment rather than the daemon's (which may hold
 * secrets).
 *
 * @param {{ socket?: string, env?: Record<string, string> }} [options] - The
 * server's socket and the clients' environment
 * @returns {TmuxRunner} The runner
 */
export const createTmuxRunner = (options = {}) => {
  const socket = options.socket ?? TMUX_SOCKET;
  const env = options.env ?? {
    LANG: 'C.UTF-8',
    ...minimalEnv(process.env),
    TERM: 'xterm-256color',
  };

  return async (args, input) => {
    const result = await runCommand('tmux', ['-L', socket, ...args], {
      env,
      timeoutMs: TMUX_TIMEOUT_MS,
      input,
    });
    if (result.code !== 0) {
      throw new Error(`tmux ${args[0]} failed: ${commandFailure(result)}`);
    }

    return result.stdout;
  };
};

/**
 * tmux ends a command at an argument that ends with `;` (and turns a final `\;`
 * into `;`), so a trailing `;` of a program argument is escaped.
 *
 * @param {string} arg - A program argument
 * @returns {string} The argument as tmux must receive it
 */
const literalArg = arg => (arg.endsWith(';') ? `${arg.slice(0, -1)}\\;` : arg);

/**
 * The pane's state, or null when the session does not exist.
 *
 * @param {TmuxRunner} run - Runs tmux
 * @param {string} pane - The pane's target
 * @returns {Promise<PaneState | null>} Whether its program exited, and how
 */
const readPaneState = async (run, pane) => {
  let text;
  try {
    text = await run([
      'display-message',
      '-p',
      '-t',
      pane,
      '#{pane_dead} #{pane_dead_status} #{session_name}:#{session_id}:#{pane_id}:#{pane_pid} #{pane_current_command}',
    ]);
  } catch {
    return null;
  }

  const [dead, status, session, command] = text.trim().split(' ');
  let identity;
  if (session && dead === '0') {
    const start = await processStartTime(Number(session.split(':').at(-1)));
    if (start !== null) {
      identity = `${session}:${start}`;
    }
  }

  return {
    ...(session && dead === '0' && { target: session }),
    ...(identity && { identity }),
    ...(command && { command }),
    dead: dead === '1',
    exitStatus: status ? Number(status) : null,
  };
};

/** A guarded input command lost its destination. */
export class PaneMismatch extends Error {}

/**
 * Check the selected pane inside tmux, including when a pane was respawned
 * under the same id. The nested command must also target that exact pane.
 *
 * @param {TmuxRunner} run - The runner
 * @param {string} identity - Validated session, pane and process
 * @param {(pane: string) => string} command - A tmux command
 * @param {string} [input] - Buffer contents on stdin
 */
const guardedInput = async (run, identity, command, input) => {
  const [, session, pane, pid, start] = identity.split(':');
  if (!/^\$\d+$/.test(session) || !/^%\d+$/.test(pane) || !/^\d+$/.test(pid)) {
    throw new PaneMismatch();
  }
  if (start) {
    const actual = await processStartTime(Number(pid));
    if (String(actual) !== start) {
      throw new PaneMismatch();
    }
  }
  const expected = `${session}:${pane}:${pid}:0:1:1`;
  const live =
    '#{session_id}:#{pane_id}:#{pane_pid}:#{pane_dead}:#{window_active}:#{pane_active}';
  const result = await run(
    [
      'if-shell',
      '-F',
      '-t',
      pane,
      `#{==:${live},${expected}}`,
      command(pane),
      'display-message -p mismatch',
    ],
    input
  );
  if (result.trim()) {
    throw new PaneMismatch();
  }
};

/**
 * A buffer belongs to the whole server. Keep one per session and discard
 * it if the pane changes while tmux is reading stdin.
 * @param {TmuxRunner} run - The runner
 * @param {{pane: string, buffer: string}} target - Session and buffer
 * @param {string} text - Message
 * @param {string} identity - Validated pane
 */
const pasteThrough = async (run, { pane, buffer }, text, identity) => {
  try {
    await guardedInput(run, identity, () => `load-buffer -b ${buffer} -`, text);
    const live = await readPaneState(run, pane);
    if ((live?.identity ?? live?.target) !== identity) {
      throw new PaneMismatch();
    }
    await guardedInput(
      run,
      identity,
      id => `paste-buffer -p -d -b ${buffer} -t ${id}`
    );
  } catch (error) {
    await run(['delete-buffer', '-b', buffer]).catch(() => '');
    throw error;
  }
};

/**
 * The orchestrator's tmux session, driven through `run`.
 *
 * @param {{ run?: TmuxRunner, socket?: string, session?: string }} [options]
 * - The runner, socket and session name
 * @returns {Tmux} The session's operations
 */
export const createTmux = (options = {}) => {
  const socket = options.socket ?? TMUX_SOCKET;
  const session = options.session ?? TMUX_SESSION;
  const run = options.run ?? createTmuxRunner({ socket });
  // `=` makes tmux match the session name exactly instead of as a prefix.
  const target = `=${session}`;
  const pane = `${target}:`;
  const buffer = `${TMUX_PASTE_BUFFER}-${encodeURIComponent(session)}`;

  return {
    socket,
    session,

    /**
     * The pane's state.
     *
     * @returns {Promise<PaneState | null>} Null when there is no session
     */
    paneState: () => readPaneState(run, pane),

    /**
     * Whether the session exists and its program still runs.
     *
     * @returns {Promise<boolean>} True while it runs
     */
    async hasSession() {
      const state = await readPaneState(run, pane);

      return state !== null && !state.dead;
    },

    /**
     * Starts the session. Several arguments after the options make tmux exec
     * the command directly, without a shell. remain-on-exit is set in the same
     * command list, before the server can see the program exit, so even an
     * instant exit keeps its pane.
     *
     * @param {{ cwd: string, argv: string[], width?: number, height?: number }}
     * options - The program and its window
     * @returns {Promise<void>}
     */
    async newSession({ cwd, argv, width = TMUX_WIDTH, height = TMUX_HEIGHT }) {
      await run([
        'new-session',
        '-d',
        '-s',
        session,
        '-x',
        String(width),
        '-y',
        String(height),
        '-c',
        cwd,
        ...argv.map(literalArg),
        ';',
        'set-option',
        '-w',
        '-t',
        pane,
        'remain-on-exit',
        'on',
      ]);
    },

    /**
     * Ends the session; one that is already gone is fine.
     *
     * @returns {Promise<void>}
     */
    async killSession() {
      await run(['kill-session', '-t', target]).catch(() => '');
    },

    /**
     * The pane's text.
     *
     * @param {{ lines?: number }} [options] - How many lines of history
     * @returns {Promise<string>} The snapshot
     */
    capture: ({ lines = PANE_LINES } = {}) =>
      run(['capture-pane', '-p', '-J', '-t', pane, '-S', `-${lines}`]),

    /**
     * Types text as is, without pressing Enter.
     *
     * @param {string} text - The text
     * @param {string} identity - Validated pane
     */
    async sendLiteral(text, identity) {
      // if-shell parses a command string. Hex keeps arbitrary text out of
      // the tmux command language while sending its exact UTF-8 bytes.
      const bytes = Buffer.from(text).toString('hex').match(/../g);
      if (bytes) {
        await guardedInput(
          run,
          identity,
          id => `send-keys -t ${id} -H ${bytes.join(' ')}`
        );
      }
    },

    /**
     * Load from stdin, then recheck the full identity before pasting.
     * @param {string} text - The text
     * @param {string} identity - Validated pane
     */
    pasteText: (text, identity) =>
      pasteThrough(run, { pane, buffer }, text, identity),

    /**
     * @param {'C-u'|'Enter'} key - Named key
     * @param {string} identity - Validated pane
     */
    sendKeys: (key, identity) =>
      guardedInput(run, identity, id => `send-keys -t ${id} ${key}`),
  };
};
