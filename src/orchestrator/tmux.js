import { commandFailure, minimalEnv, runCommand } from "../core/process.js";

export const TMUX_SOCKET = "vespiary";
export const TMUX_SESSION = "vespiary-orchestrator";
const TMUX_TIMEOUT_MS = 10_000;

/**
 * Runs one tmux command (arguments after `-L <socket>`). Rejects on a non-zero exit.
 * @typedef {(args: string[]) => Promise<string>} TmuxRunner
 */

/**
 * The real runner. tmux forks its server from the first client, and the server's environment becomes the base of every
 * pane, so clients get an explicit minimal environment rather than the daemon's (which may hold secrets).
 * @param {{ socket?: string, env?: Record<string, string> }} [options]
 * @returns {TmuxRunner}
 */
export function createTmuxRunner(options = {}) {
  const socket = options.socket ?? TMUX_SOCKET;
  const env = options.env ?? { LANG: "C.UTF-8", ...minimalEnv(process.env), TERM: "xterm-256color" };
  return async (args) => {
    const result = await runCommand("tmux", ["-L", socket, ...args], { env, timeoutMs: TMUX_TIMEOUT_MS });
    if (result.code !== 0) throw new Error(`tmux ${args[0]} failed: ${commandFailure(result)}`);
    return result.stdout;
  };
}

/**
 * @typedef {object} Tmux
 * @property {string} socket
 * @property {string} session
 * @property {() => Promise<boolean>} hasSession   the session exists and its program still runs
 * @property {() => Promise<PaneState | null>} paneState   null: no session
 * @property {(options: { cwd: string, argv: string[], width?: number, height?: number }) => Promise<void>} newSession
 * @property {() => Promise<void>} killSession
 * @property {(options?: { lines?: number }) => Promise<string>} capture
 * @property {(text: string) => Promise<void>} sendLiteral
 * @property {(...keys: string[]) => Promise<void>} sendKeys
 */

/**
 * @typedef {object} PaneState
 * @property {boolean} dead            the program exited; the pane stays (remain-on-exit) so its output can be read
 * @property {number | null} exitStatus
 */

/**
 * tmux ends a command at an argument that ends with `;` (and turns a final `\;` into `;`), so a trailing `;` of a
 * program argument is escaped.
 * @param {string} arg
 */
const literalArg = (arg) => (arg.endsWith(";") ? `${arg.slice(0, -1)}\\;` : arg);

/**
 * @param {{ run?: TmuxRunner, socket?: string, session?: string }} [options]
 * @returns {Tmux}
 */
export function createTmux(options = {}) {
  const socket = options.socket ?? TMUX_SOCKET;
  const session = options.session ?? TMUX_SESSION;
  const run = options.run ?? createTmuxRunner({ socket });
  // `=` makes tmux match the session name exactly instead of as a prefix.
  const target = `=${session}`;
  const pane = `${target}:`;

  /** @returns {Promise<PaneState | null>} */
  const paneState = async () => {
    let text;
    try {
      text = await run(["display-message", "-p", "-t", pane, "#{pane_dead} #{pane_dead_status}"]);
    } catch {
      return null;
    }
    const [dead, status] = text.trim().split(" ");
    return { dead: dead === "1", exitStatus: status ? Number(status) : null };
  };

  return {
    socket,
    session,
    paneState,

    async hasSession() {
      const state = await paneState();
      return state !== null && !state.dead;
    },

    async newSession({ cwd, argv, width = 220, height = 50 }) {
      // Several arguments after the options make tmux exec the command directly, without a shell. The option is set
      // in the same command list, before the server can see the program exit, so even an instant exit keeps its pane.
      await run([
        "new-session",
        "-d",
        "-s",
        session,
        "-x",
        String(width),
        "-y",
        String(height),
        "-c",
        cwd,
        ...argv.map(literalArg),
        ";",
        "set-option",
        "-w",
        "-t",
        pane,
        "remain-on-exit",
        "on",
      ]);
    },

    async killSession() {
      try {
        await run(["kill-session", "-t", target]);
      } catch {
        // Already gone.
      }
    },

    async capture({ lines = 60 } = {}) {
      return run(["capture-pane", "-p", "-J", "-t", pane, "-S", `-${lines}`]);
    },

    async sendLiteral(text) {
      await run(["send-keys", "-t", pane, "-l", text]);
    },

    async sendKeys(...keys) {
      await run(["send-keys", "-t", pane, ...keys]);
    },
  };
}
