import { createConnection } from 'node:net';
import { isAbsolute } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { commandFailure, minimalEnv, runCommand } from '#core/process.mjs';
import { consoleSize } from '#web/lib/console-size.mjs';

import {
  PANE_LINES,
  TMUX_HEIGHT,
  TMUX_PASTE_BUFFER,
  TMUX_SESSION,
  TMUX_SOCKET,
  TMUX_TIMEOUT_MS,
  TMUX_WIDTH,
} from '../constants.mjs';

/** @import { ConsoleSize } from '#web/lib/console-size.mjs' */
/** @import { CursorCapture } from './types.d.ts' */
/** @import { PaneState, Tmux, TmuxProbe, TmuxRunner } from '../types.d.ts' */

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
    const result = await runCommand(
      'tmux',
      [isAbsolute(socket) ? '-S' : '-L', socket, ...args],
      {
        env,
        timeoutMs: TMUX_TIMEOUT_MS,
        input,
      }
    );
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
      '#{pane_width} #{pane_height} #{pane_dead} #{pane_dead_status}',
    ]);
  } catch {
    return null;
  }

  if (!/^\d+ \d+ [01](?: \d+)?$/u.test(text.trim())) {
    return null;
  }

  const [width, height, dead, status] = text.trim().split(' ');

  return {
    columns: Number(width),
    height: Number(height),
    dead: dead === '1',
    exitStatus: status ? Number(status) : null,
  };
};

/**
 * A missing or stale socket corroborates tmux's no-server diagnostic.
 * @param {string} path - The socket tmux tried
 * @returns {Promise<boolean>} True only on a definitive connection failure
 */
const noServer = async path => {
  const socket = createConnection({ path });
  try {
    return await new Promise(resolve => {
      socket.once('connect', () => resolve(false));
      socket.once('error', error => {
        const { code } = /** @type {NodeJS.ErrnoException} */ (error);
        resolve(code === 'ENOENT' || code === 'ECONNREFUSED');
      });
      socket.setTimeout(TMUX_TIMEOUT_MS, () => resolve(false));
    });
  } finally {
    socket.destroy();
  }
};

/**
 * Only has-session can establish absence. A failed pane read never can.
 * @param {TmuxRunner} run - Runs tmux
 * @param {string} target - Exact session target
 * @returns {Promise<TmuxProbe>} The session and its pane, if readable
 */
const probe = async (run, target) => {
  try {
    await run(['has-session', '-t', target]);
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message.replace(/^tmux has-session failed: /u, '')
        : '';
    if (
      message === `can't find session: ${target}` ||
      message === `can't find session: ${target.slice(1)}`
    ) {
      return { state: 'absent' };
    }
    const path =
      /^(?:no server running on (\/[^\n]+)|error connecting to (\/[^\n]+) \(No such file or directory\))$/u.exec(
        message
      );
    const socket = path?.[1] ?? path?.[2];
    if (socket) {
      const missing = await noServer(socket).catch(() => false);
      if (missing) {
        return { state: 'absent' };
      }
    }
    return { state: 'unknown' };
  }
  const pane = await readPaneState(run, `${target}:`);
  return pane ? { state: 'present', pane } : { state: 'unknown' };
};

/**
 * Pastes text through a tmux buffer, bracketed when the program asked for it,
 * so newlines stay in the text instead of pressing Enter. The buffer is loaded
 * from stdin, since a command argument is limited in size, and deleted after.
 * Buffers belong to the whole tmux server, so each session pastes through a
 * buffer of its own: two sessions pasting at once would otherwise send each
 * other's text.
 *
 * @param {TmuxRunner} run - The runner
 * @param {{ pane: string, buffer: string }} target - The pane, and the
 * session's buffer
 * @param {string} text - The text
 * @param {() => boolean} [leading] - Check the term after loading the buffer
 * @returns {Promise<void>}
 */
const pasteThrough = async (run, { pane, buffer }, text, leading) => {
  await run(['load-buffer', '-b', buffer, '-'], text);
  if (leading && !leading()) {
    await run(['delete-buffer', '-b', buffer]);
    return;
  }
  await run(['paste-buffer', '-p', '-d', '-b', buffer, '-t', pane]);
};

/**
 * The pane's text.
 * @param {TmuxRunner} run - Terminal runner
 * @param {string} pane - Pane target
 *
 * @param {{ lines?: number, ansi?: boolean }} [options] - How many lines of history
 * @returns {Promise<string>} The snapshot
 */
const capturePane = (run, pane, { lines = PANE_LINES, ansi = false } = {}) =>
  run([
    'capture-pane',
    '-p',
    '-J',
    ...(ansi ? ['-e'] : []),
    '-t',
    pane,
    '-S',
    `-${lines}`,
  ]);

/**
 * Keep physical rows and read the cursor in the same tmux command list
 * so soft wraps and history do not shift its row in the capture.
 * @param {TmuxRunner} run - Terminal runner
 * @param {string} pane - Pane target
 * @returns {Promise<CursorCapture>} Capture and cursor
 */
const captureWithCursor = async (run, pane) => {
  const result = await run([
    'display-message',
    '-p',
    '-t',
    pane,
    '#{cursor_x} #{cursor_y} #{pane_height} #{history_size} #{history_limit}',
    ';',
    'capture-pane',
    '-pe',
    '-t',
    pane,
    '-S',
    `-${PANE_LINES}`,
  ]);
  const separator = result.indexOf('\n');
  const header = /^(\d+) (\d+) (\d+) (\d+)(?: (\d*))?$/u.exec(
    result.slice(0, separator)
  );
  if (!header) {
    throw new Error('tmux did not return the pane cursor');
  }
  const [, column, row, height, history, limit] = header;
  // tmux evicts a tenth of the history at once. Within that last batch,
  // history_size can repeat after scrolling and cannot anchor a draft.
  const rolloverStart = Number(limit) - Math.ceil(Number(limit) / 10);
  const text = result.slice(separator + 1);
  const lineCount = text.split('\n').length - 1;
  return {
    text,
    cursorRow: lineCount - Number(height) + Number(row),
    cursorColumn: Number(column),
    firstRow:
      Number(history) < rolloverStart
        ? Math.max(0, Number(history) - PANE_LINES)
        : undefined,
  };
};

/**
 * Only keys, resizes and focus changes of an attached terminal move its
 * activity time; what Vespiary sends and the program prints do not.
 * @param {TmuxRunner} run - Socket runner
 * @param {string} target - Exact session target
 * @returns {Promise<number | null>} Since a terminal last did, null with none
 */
const clientIdle = async (run, target) => {
  const list = await run([
    'list-clients',
    '-t',
    target,
    '-F',
    '#{client_activity}',
  ]);
  const times = list.split('\n').filter(Boolean).map(Number);
  return times.length
    ? Math.max(0, Date.now() - Math.max(...times) * 1000)
    : null;
};

/**
 * Let tmux follow real clients again immediately after a detached resize.
 * @param {TmuxRunner} run - Socket runner
 * @param {string} pane - Exact session target
 * @param {ConsoleSize} size - Desired cells
 * @returns {Promise<boolean>}
 * Whether tmux can put the window back under client control.
 */
const resizeWindow = async (run, pane, size) => {
  const { columns, rows } = consoleSize(size.columns, size.rows);
  const info = await run([
    'display-message',
    '-p',
    '-t',
    pane,
    '#{session_attached} #{window_width} #{window_height} #{pane_dead}',
  ]);
  const [attached, width, height, dead] = info.trim().split(' ');
  if (attached !== '0') {
    return true;
  }
  if (dead === '0' && (Number(width) !== columns || Number(height) !== rows)) {
    await run([
      'resize-window',
      '-t',
      pane,
      '-x',
      String(columns),
      '-y',
      String(rows),
      ';',
      'set-option',
      '-w',
      '-t',
      pane,
      'window-size',
      'smallest',
    ]);
    await sleep(150);
  }
  return false;
};

/**
 * Serialize changes and let capture (including prompt detection) wait for redraw.
 * @param {TmuxRunner} run - Socket runner
 * @param {string} pane - Exact session target
 * @returns {{ read: TmuxRunner; resize(size: ConsoleSize): Promise<boolean>; }}
 * Ordered accessors that share the window's resize barrier.
 */
const windowAccess = (run, pane) => {
  let settled = Promise.resolve();
  /** Share the redraw barrier with cursor-based prompt checks.
   * @type {TmuxRunner}
   */
  const read = async (args, input) => {
    await settled;
    return run(args, input);
  };
  return {
    read,
    /**
     * @param {ConsoleSize} size - Requested cells
     * @returns {Promise<boolean>}
     * Whether the resized window is currently attached.
     */
    async resize(size) {
      const previous = settled;
      let attached = false;
      /** Keep a missing session from blocking future captures. */
      const apply = async () => {
        await previous;
        try {
          attached = await resizeWindow(run, pane, size);
        } catch {
          // A stopped session can still serve its saved exit frame.
        }
      };
      settled = apply();
      await settled;
      return attached;
    },
  };
};

/**
 * The orchestrator's tmux session, driven through `run`.
 *
 * @param {{ run?: TmuxRunner, socket?: string, session?: string }} [options]
 * - The runner, socket and session name
 * @returns {Tmux} The session's operations
 */
export const createTmux = (options = {}) => {
  const { socket = TMUX_SOCKET, session = TMUX_SESSION } = options;
  const run = options.run ?? createTmuxRunner({ socket });
  // `=` makes tmux match the session name exactly instead of as a prefix.

  const pane = `=${session}:`;
  const { read, resize } = windowAccess(run, pane);
  const buffer = `${TMUX_PASTE_BUFFER}-${session}`;

  return {
    socket,
    session,
    /**
     * Checks session existence before interpreting the pane.
     *
     * @returns {Promise<TmuxProbe>}
     * The probed session state, including whether the pane can be read.
     */
    probe: () => probe(run, `=${session}`),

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
      await run(['kill-session', '-t', `=${session}`]).catch(() => '');
    },

    resize,
    clientIdleMs: clientIdle.bind(null, run, `=${session}`),
    capture: capturePane.bind(null, read, pane),

    captureWithCursor: captureWithCursor.bind(null, read, pane),

    /**
     * Types literal text without submitting it.
     *
     * @param {string} text - The text
     * @returns {Promise<void>}
     */
    async sendLine(text) {
      const send = ['send-keys', '-t', pane];
      await run([...send, '-l', '--', literalArg(text)]);
    },

    /**
     * Pastes text of any length as one paste (see `pasteThrough`).
     *
     * @param {string} text - The text
     * @param {() => boolean} [leading] - Whether this session still leads
     * @returns {Promise<void>}
     */
    pasteText: pasteThrough.bind(null, run, { pane, buffer }),

    /**
     * Presses keys by name (`Enter`).
     *
     * @param {...string} keys - The keys
     * @returns {Promise<void>}
     */
    async sendKeys(...keys) {
      await run(['send-keys', '-t', pane, ...keys]);
    },
  };
};
