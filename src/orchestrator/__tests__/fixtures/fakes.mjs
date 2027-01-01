import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';

import { createLogger } from '#core/logger.mjs';
import { createSecrets } from '#core/secrets.mjs';
import { buildClaudeInteractive } from '#providers/claude/invocation.mjs';
import { SYSTEM_PATH } from '#test/constants.mjs';
import { mockHookHost } from '#test/hook-host.mjs';
import { createTestServices, TEST_KEY } from '#test/services.mjs';

import { createOrchestrator } from '../../controller.mjs';

mockHookHost();

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Orchestrator } from '../../controller.mjs' */
/**
 * @import {
 *   BuildOptions,
 *   DetectResult,
 *   Invocation,
 *   ProviderAdapter,
 * } from '#providers/types.d.ts'
 */
/** @import { Spawner, Tmux } from '../../types.d.ts' */

export const READY_PANE = 'Claude\n\n> \n';
export const DRAFT_PANE = 'Claude\n\n> try this\n';
export const SUGGESTION_PANE = 'Claude\n\n> \x1b[38;5;244mtry this\x1b[0m\n';
export const DIALOG_PANE =
  'Bash(git push --force)\nDo you want to proceed?\n❯ 1. Yes\n  2. No\n';

/**
 * A tmux stand-in: one session, a pane whose text the test sets, and a log of
 * what was typed.
 *
 * @returns {Tmux & { typed: (string | string[] | { paste: string;
 * })[];
 * sessions: { cwd: string;
 * argv: string[];
 * }[];
 * captures: string[];
 * state: { alive: boolean;
 * dead: boolean;
 * exitStatus: number | null;
 * pane: string;
 * kills: number;
 * };
 * }}
 */
export function createFakeTmux() {
  /** @type {(string | string[] | { paste: string })[]} */
  const typed = [];
  /** @type {{ cwd: string, argv: string[] }[]} */
  const sessions = [];
  /** @type {string[]} */
  const captures = [];
  /**
   * alive: the session exists; dead: its program exited and tmux keeps the pane
   * (remain-on-exit).
   */
  const state = {
    alive: false,
    dead: false,
    exitStatus: /** @type {number | null} */ (null),
    pane: READY_PANE,
    kills: 0,
  };
  /**
   * Typing replaces Claude's faint suggestion. A long paste shows as a chip.
   * @param {string} text - Visible input
   */
  const type = text => {
    const lines = state.pane.split('\n');
    const index = lines.findLastIndex(line =>
      /^[>❯›]/u.test(stripVTControlCharacters(line))
    );
    const prompt = lines[index] ?? '';
    const plain = stripVTControlCharacters(prompt);
    const ghost = ['2', '90', '38;5;244', '38;2;153;153;153'].some(style =>
      prompt.includes(`\x1b[${style}m`)
    );
    lines[index] = `${ghost ? `\x1b[0m${plain[0]}` : plain.trimEnd()} ${text}`;
    state.pane = lines.join('\n');
  };

  /** @type {Tmux & { typed: typeof typed, sessions: typeof sessions, captures: string[], state: typeof state }} */
  const tmux = {
    socket: 'vespiary-test',
    session: 'orch-test',
    typed,
    sessions,
    captures,
    state,
    async probe() {
      const pane = await tmux.paneState();
      return pane ? { state: 'present', pane } : { state: 'absent' };
    },
    async hasSession() {
      return state.alive && !state.dead;
    },
    async paneState() {
      return state.alive
        ? {
            columns: 132,
            height: 40,
            dead: state.dead,
            exitStatus: state.dead ? state.exitStatus : null,
          }
        : null;
    },
    async newSession({ cwd, argv }) {
      sessions.push({ cwd, argv });
      state.alive = true;
      state.dead = false;
      state.pane = READY_PANE;
    },
    async killSession() {
      if (state.alive) {
        state.kills += 1;
      }
      state.alive = false;
      state.dead = false;
    },
    async capture({ ansi } = {}) {
      if (!state.alive) {
        throw new Error('tmux capture-pane failed: no such session');
      }
      const pane = captures.shift() ?? state.pane;
      return ansi ? pane : stripVTControlCharacters(pane);
    },
    async sendLine(text) {
      typed.push(text);
      type(text);
    },
    async pasteText(text) {
      typed.push({ paste: text });
      type(`[Pasted Content ${Array.from(text).length} chars]`);
    },
    async sendKeys(...keys) {
      const last = typed.findLast(
        entry => typeof entry === 'string' || 'paste' in entry
      );
      const lines = stripVTControlCharacters(state.pane).split('\n');
      const index = lines.findLastIndex(line => /^[>❯›]/u.test(line));
      if (keys[0] === 'C-u') {
        lines[index] = `${lines[index][0]} `;
        state.pane = lines.join('\n');
      } else if (
        keys[0] === 'Enter' &&
        last &&
        /^.[ \t]*\S/u.test(lines[index] ?? '')
      ) {
        const framed = /^─+$/u.test(lines[index - 1] ?? '');
        const turn =
          typeof last === 'string' ? lines[index] : `> ${last.paste}`;
        lines[index] = `${lines[index][0]} `;
        const codex = lines[index].startsWith('›');
        const reply = [codex ? '• Done' : '⏺ Done', ''];
        if (codex) {
          lines[index] += '\x1b[2mAsk Codex to do anything\x1b[0m';
        }
        lines.splice(framed ? index - 1 : index, 0, turn, '', ...reply);
        state.pane = lines.join('\n');
      }
      typed.push(keys);
    },
  };
  return tmux;
}

/**
 * A provider adapter that records its build options and runs a small node
 * script for headless turns.
 * @param {{ headlessScript?: string, interactive?: boolean, headless?: boolean, sessionUsage?: boolean,
 *   detected?: DetectResult, interactiveEnv?: Record<string, string>,
 *   readUsageWindows?: ProviderAdapter['readUsageWindows'] }} [options]
 * @returns {ProviderAdapter & { builds: BuildOptions[];
 * turns: BuildOptions[];
 * }}
 */
export function createFakeProvider(options = {}) {
  /** @type {BuildOptions[]} */
  const builds = [];
  /** @type {BuildOptions[]} */
  const turns = [];
  /** @type {ProviderAdapter & { builds: BuildOptions[], turns: BuildOptions[] }} */
  const adapter = {
    id: 'claude',
    label: 'Fake Claude',
    capabilities: {
      orchestrator: true,
      swarm: true,
      headless: options.headless ?? true,
      interactive: options.interactive ?? true,
      hooks: true,
      sandbox: false,
      mcp: true,
    },
    capabilitiesFor() {
      return adapter.capabilities;
    },
    checkRole: () => null,
    sessionUsage: options.sessionUsage,
    readUsageWindows: options.readUsageWindows,
    detect: async () =>
      options.detected ?? { installed: true, version: '1.0.0' },
    buildExec() {
      throw new Error('not used by the orchestrator');
    },
    buildInteractive(opts) {
      builds.push(opts);
      return {
        command: '/opt/fake/agent',
        args: [
          '--model',
          String(opts.model),
          ...(opts.resume ? ['--continue'] : []),
          String(opts.initialPrompt),
        ],
        env: {
          FAKE_PROVIDER_ENV: '1',
          ...(opts.statusLine && {
            VESPIARY_STATUS_LINE_FILE: opts.statusLine.file,
          }),
          ...options.interactiveEnv,
        },
        stdin: 'ignore',
        files: [
          ...buildClaudeInteractive({
            ...opts,
            detected: { installed: true, version: '2.1.295' },
          }).files.filter(file => file.path.endsWith('claude-settings.json')),
          {
            path: join(String(opts.filesDir), 'settings.json'),
            content: '{}\n',
            mode: 0o600,
          },
          {
            path: join(String(opts.filesDir), 'shared.json'),
            content: 'new\n',
            mode: 0o600,
            onlyIfMissing: true,
          },
        ],
        parser: 'fake',
      };
    },
    buildHeadlessTurn(opts) {
      turns.push(opts);
      return /** @type {Invocation} */ ({
        command: process.execPath,
        args: [
          '-e',
          options.headlessScript ?? HEADLESS_SCRIPT,
          String(opts.sessionId ?? ''),
        ],
        env: { FAKE_PROVIDER_ENV: '1' },
        stdin: 'prompt',
        files: [],
        parser: 'fake',
      });
    },
    parseOutputLine(line) {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    },
    paneHints: {
      busy: [/esc to interrupt/i],
      ready: [/^>\s*$/m],
      dialog: [/Do you want to proceed\?/],
      limited: [/^\s*⎿\s+You've hit your\b.*\blimit\b/i],
      prompt: [/^> \S/],
      reply: [/^\s*[⏺⎿]/],
      login: [/^\s*Select login method:/m],
      setup: [/^\s*Security notes:\s*$/m],
    },
    credentialEnv: [],
    credentialEnvFor: () => ({}),
    instructionsFile: 'CLAUDE.md',
    loginFiles: [],
    login: null,
    builds,
    turns,
  };
  return adapter;
}

/**
 * Echoes the prompt, reports a session id and usage, and the env names it got.
 */
export const HEADLESS_SCRIPT = `
let input = "";
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  const out = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
  out({ type: "session", sessionId: "sess-" + (process.argv[1] || "new") });
  out({ type: "text", text: "prompt: " + input.split("\\n")[0] });
  out({ type: "text", text: "--password hunter42" });
  out({ type: "tool", name: "list_requests" });
  out({ type: "text", text: "env: " + Object.keys(process.env).filter((name) => /^(VESPIARY_|FAKE_|SECRET)/.test(name)).sort().join(",") });
  out({ type: "usage", usage: { scope: "total", entries: [{ model: "fake-1", inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0.01 }] } });
  out({ type: "result", text: "done" });
});
`;

/** The stores of the harnesses that are open. */
const stores = new Set();

/**
 * Lets the work under way go on. A database runs on threads of its own, so a
 * turn of the event loop alone does not finish a question: each round also
 * waits for the one asked behind all the others.
 *
 * @param {number} [rounds] - How many questions in a row may still follow
 * @returns {Promise<void>}
 */
export async function settle(rounds = 20) {
  for (let round = 0; round < rounds; round += 1) {
    await setImmediate();
    await Promise.all(
      Array.from(stores, store => store.get('SELECT 1 AS settled'))
    );
  }
}

/**
 * An orchestrator over fresh services, a fake tmux, a fake provider and a
 * manual clock; ticks run only when called.
 * @param
 * {{ alternatives?: Record<string,ProviderAdapter>, provider?: ReturnType<typeof createFakeProvider>, leader?: boolean, spawn?: Spawner }}
 * [options]
 * @returns {Promise<TestServices & {ctx: Omit<ModuleContext, 'config'> &
 * {config: any}, tmux: ReturnType<typeof createFakeTmux>, provider:
 * ReturnType<typeof createFakeProvider>, leader: {value: boolean},
 * orchestrator: Orchestrator, countOf: (type: string) => number, close: () =>
 * Promise<void>}>}
 */
export async function createHarness(options = {}) {
  const t = await createTestServices();
  stores.add(t.store);
  const tmux = createFakeTmux();
  // The harness retains the whole pane, including row zero, across pastes.
  tmux.captureWithCursor = async () => {
    const text = await tmux.capture({ ansi: true });
    return { text, cursorRow: -1, cursorColumn: -1, firstRow: 0 };
  };
  const provider = options.provider ?? createFakeProvider();
  const leader = { value: options.leader ?? true };
  const ctx = {
    config: /** @type {any} */ ({
      listen: { host: '0.0.0.0', port: 7777 },
      cluster: { nodeName: 'alpha' },
    }),
    services: t.services,
    events: t.events,
    log: createLogger({ level: process.env.TEST_LOG ?? 'silent' }),
    paths: t.paths,
    nodeId: t.nodeId,
    isLeader: () => leader.value,
    leaderEpoch: () => (leader.value ? 1 : 0),
    verifyLeader: async () => leader.value,
    url: () => null,
    secrets: createSecrets(TEST_KEY),
    clock: t.clock,
  };
  const orchestrator = createOrchestrator({
    ctx,
    spawn: options.spawn,
    tmux,
    getProvider: id => options.alternatives?.[id] ?? provider,
    sleep: async () => {},
    tickMs: 0,
    wakeDebounceMs: 0,
    env: {
      PATH: SYSTEM_PATH,
      HOME: '/home/test',
      SECRET_DAEMON_TOKEN: 'must-not-leak',
    },
    nodePath: '/usr/bin/node',
  });
  return {
    ...t,
    ctx,
    tmux,
    provider,
    leader,
    orchestrator,
    /**
     * @param {string} type
     * @returns {number}
     */
    countOf: type => t.recorded.filter(event => event.type === type).length,
    async close() {
      await orchestrator.stop();
      stores.delete(t.store);
      await t.cleanup();
    },
  };
}
