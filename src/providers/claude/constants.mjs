import { join } from 'node:path';

import { capabilities } from '../utils.mjs';

/**
 * Claude Code CLI flags, checked against
 * https://code.claude.com/docs/en/cli-reference (2026-12). Kept in one table so
 * a rename upstream is a one-line fix.
 */
export const CLAUDE_FLAGS = Object.freeze({
  print: '-p',
  inputFormat: '--input-format',
  noSessionPersistence: '--no-session-persistence',
  outputFormat: '--output-format',
  streamJson: 'stream-json',
  verbose: '--verbose',
  permissionMode: '--permission-mode',
  mcpConfig: '--mcp-config',
  settings: '--settings',
  model: '--model',
  addDir: '--add-dir',
  resume: '--resume',
  continue: '--continue',
  readOnlyMode: 'plan',
  settingSources: '--setting-sources',
  userSettingsOnly: 'user',
  strictMcpConfig: '--strict-mcp-config',
  appendSystemPromptFile: '--append-system-prompt-file',
});

/** Keep project settings and MCP servers out of jobs and model discovery. */
export const ISOLATION_ARGS = Object.freeze([
  CLAUDE_FLAGS.settingSources,
  CLAUDE_FLAGS.userSettingsOnly,
  CLAUDE_FLAGS.strictMcpConfig,
]);

/** Print mode with the JSON event stream, for jobs and headless turns. */
export const PRINT_ARGS = Object.freeze([
  CLAUDE_FLAGS.print,
  CLAUDE_FLAGS.outputFormat,
  CLAUDE_FLAGS.streamJson,
  CLAUDE_FLAGS.verbose,
]);

/**
 * Permission rule that lets the agent call every Vespiary MCP tool; the
 * token's role decides which ones exist.
 */
export const CLAUDE_MCP_ALLOW_RULE = 'mcp__vespiary__*';

/**
 * Project memory files `--setting-sources user` stops loading, handed to a job
 * explicitly instead.
 */
export const PROJECT_MEMORY_FILES = Object.freeze([
  'CLAUDE.md',
  join('.claude', 'CLAUDE.md'),
]);

export const CLAUDE_CAPABILITIES = capabilities({
  orchestrator: true,
  swarm: true,
  headless: true,
  interactive: true,
  hooks: true,
  sandbox: true,
  mcp: true,
});

export const CLAUDE_CREDENTIAL_ENV = Object.freeze([
  'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CONFIG_DIR',
]);

/**
 * Claude Code's global config (account state, per-project trust) in
 * CLAUDE_CONFIG_DIR or HOME, and the older name it still reads first.
 */
export const CLAUDE_GLOBAL_CONFIG = '.claude.json';
export const CLAUDE_LEGACY_GLOBAL_CONFIG = '.config.json';

/**
 * The first-run theme picker: its title with one of its options, which are
 * numbered in older releases and not in newer ones (2.1.348: "❯ ✔ Auto (match
 * terminal)"). Its preview can push the title out of the live tail, so its
 * last options with what only the picker shows (a number, or its footer) are
 * enough. Read only while no dialog asking a human shows (`question`): a file
 * or command preview can quote any of these lines.
 */
const CLAUDE_THEME_PICKER = [
  /^\s*Choose the text style that looks best with your terminal\s*$[\s\S]*^\s*(?:❯\s*)?(?:\d\.\s+)?(?:✔\s*)?(?:Auto \(match terminal\)|(?:Dark|Light) mode)\b/m,
  /^\s*(?:❯\s*)?\d\.\s+Light mode \(ANSI colors only\)/m,
  /^\s*(?:❯\s*)?(?:✔\s*)?Dark mode \(ANSI colors only\)\s*\n\s*(?:❯\s*)?(?:✔\s*)?Light mode \(ANSI colors only\)\s*$[\s\S]*^\s*↑\/↓ to navigate · enter to continue\s*$/m,
];

/** The menu Claude Code can open on a usage limit. */
export const CLAUDE_LIMIT_MENU = 'usage-limit';

/**
 * Its spinner, at the left margin where a reply never puts one it quotes:
 * "· Pondering…", "✻ Pondering… (5s · ↓ 214 tokens · thought for 1s)", or
 * "✶ Running tests… (12s · esc to interrupt)" in older releases.
 */
export const CLAUDE_SPINNER =
  /^[·✢✳✶✻✽*] \S.*…(?: \((?:[^()]* · )?(?:\d+(?:\.\d+)?[smhd](?: \d+[smhd])*|[↑↓] ?[\d.,]+k? tokens|thinking|esc to interrupt)(?: · [^()]*)?\))?\s*$/mu;

/** "✻ Worked for 1m 5s", "✻ Sautéed for 7s · done 12:25 PM". */
export const CLAUDE_DONE =
  /^[·✢✳✶✻✽*] \S+ for \d+(?:\.\d+)?[smhd](?: \d+[smhd])*(?: · done .+)?\s*$/u;

/** What follows the marker of a refused login, in 2.1.353 and older releases. */
const CLAUDE_REFUSED_LOGIN =
  '(?:(?:Login|Session) expired|Not logged in|Invalid API key|OAuth token (?:revoked|(?:has )?expired)) · (?:(?:Please )?run /login|Sign in again)\\b';

/**
 * A prompt it took shows as `> text` in its history, and its reply starts with
 * ⏺ (● on some terminals) or, for a notice, ⎿. A usage-limit notice is a ⎿
 * line that starts with the limit, e.g. "⎿  You've hit your weekly limit ·
 * resets Dec 19, 12am (UTC)" or "⎿  5-hour limit reached ∙ resets 3pm".
 */
export const CLAUDE_PANE_HINTS = Object.freeze({
  composer: /** @type {const} */ ('claude'),
  busy: [
    /^\s*esc to (?:interrupt|cancel)\s*$/im,
    /^\s*[·✢✳✶✻✽*] .+\([^()\n]*\besc to (?:interrupt|cancel)\b[^()\n]*\)\s*$/imu,
    CLAUDE_SPINNER,
  ],
  // "⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt"
  busyFooter: [/(?:^\s*|· |\s{2})esc to interrupt(?=\s*$| ·|\s{2})/iu],
  done: [CLAUDE_DONE],
  // "⎿  Queued · ctrl+x ctrl+s to send now"
  queued: [/^\s+⎿\s+Queued(?: ·.*)?\s*$/u],
  queuedPrompt: [/^Press up to edit queued messages\s*$/u],
  ready: [/\? for shortcuts/i, /^\s*[>❯]\s*$/m],
  dialog: [
    /^\s*[│┃|]?\s*Do you want to (?:proceed|use this API key)\?/m,
    /^\s*[│┃|]?\s*❯\s*\d+\.\s*(Yes|No)\b/m,
    /^\s*[│┃|]?\s*Allow this\b/im,
    /^(?!\s*[⏺●⎿>❯]).*\(y\/n\)/im,
  ],
  limited: [
    /^\s*⎿\s+(?:You've|You have) (?:hit|reached) your\b.*\blimit\b/i,
    /^\s*⎿\s+(?:Claude (?:AI )?usage|[\w-]+) limit reached\b/i,
  ],
  prompt: [/^[>❯][ \u00a0]\S/],
  // A tool summary loses its ● while the tools run and once they are done.
  reply: [/^\s*[⏺●⎿]/, /^ {2}\S.* \(ctrl\+o to expand\)\s*$/u],
  failed: [/^\s*(?:[⏺●⎿]\s*)?API Error\b/i],
  // Without a usable login the TUI asks how to sign in, then waits on the
  // OAuth page's code; on a first run it asks for a theme, shows its security
  // notes and asks whether to trust the folder. None of them is a permission
  // dialog, and typing a nudge into one would answer it. classifyPane ignores
  // all of them while the input prompt is live, so a reply quoting a screen
  // does not read as one; the sign-in patterns also need what only the screen
  // shows (its numbered options, its code field, which a long OAuth URL keeps
  // in the tail when it pushes the "Browser didn't open?" line out).
  login: [
    /^\s*Select login method:\s*$[\s\S]*^\s*(?:❯\s*)?\d\.\s+(?:Claude account with subscription|Anthropic Console account)\b/m,
    /^\s*Paste code here if prompted >/m,
  ],
  // Its login ended while the input box stays: "⚠ Not logged in · run /login"
  // under the box, "∷ Login expired · Please run /login" above it.
  signedOut: {
    footer: [
      /(?:^\s*|\s{2})(?:⚠\ufe0f?\s*)?Not logged in · (?:please )?run \/login(?=\s*$| ·|\s{2})/iu,
    ],
    notice: [new RegExp(`^∷\\s+${CLAUDE_REFUSED_LOGIN}`, 'iu')],
    refusal: [new RegExp(`^\\s*⎿\\s+${CLAUDE_REFUSED_LOGIN}`, 'iu')],
  },
  // Each pattern pairs a screen's title with what only the screen shows (its
  // numbered options, its continue line), so a reply that quotes or echoes a
  // title, even on a line of its own, does not read as the screen.
  setup: [
    /^\s*Security notes:\s*$[\s\S]*^\s*Press Enter to continue/m,
    /Is this a project you created or one you trust\?[\s\S]*\bNo, exit\b/,
    /Do you trust the files in this folder\?[\s\S]*\bNo, exit\b/,
    /^\s*Use Claude Code's terminal setup\?[\s\S]*\/terminal-setup/m,
    // An API key in the environment that this config has not seen yet.
    /Detected a custom API key in your environment[\s\S]*\b2\.\s+No \(recommended\)/,
  ],
  // The key help of its select dialogs, so one no pattern here knows is
  // still seen as waiting on a human. Vespiary never answers any of them.
  select: [
    /\benter to (?:confirm|select|continue)\b/i,
    /↑\/↓ to (?:navigate|select)/i,
    /\besc to (?:cancel|exit|reject)\b/i,
  ],
  // A permission or plan approval dialog, and AskUserQuestion's markers: a
  // dialog asking a human, whose preview or question can quote the theme
  // picker or the renderer offer.
  question: [
    /Do you want to/,
    /Would you like to proceed/,
    /\bproceed\?/,
    /\bAllow\b/,
    /Ready to code\?/,
    /Ready to submit your answers\?/,
    /^\s*(?:[❯>]\s*)?\d+\.\s+(?:Type something|Chat about this)\b/m,
    /[☐☒]/,
    /\bEnter to select\b/i,
  ],
  // The prompts it can hold the orchestrator on that Vespiary names in its
  // alert. The orchestrator's settings and its config under $VESPIARY_HOME
  // keep both from showing (onboarding.mjs, invocation.mjs).
  prompts: [
    {
      id: 'theme',
      title: 'Choose the text style that looks best with your terminal',
      match: CLAUDE_THEME_PICKER,
      options: [
        'Auto (match terminal)',
        'Dark mode',
        'Light mode',
        'Dark mode (colorblind-friendly)',
        'Light mode (colorblind-friendly)',
        'Dark mode (ANSI colors only)',
        'Light mode (ANSI colors only)',
      ],
      screen: /** @type {const} */ ('setup'),
    },
    {
      id: 'fullscreen-renderer',
      title: 'Try the new fullscreen renderer?',
      // Exactly its two options and its footer, so a question that only
      // borrows the title does not read as it.
      match: [
        /^\s*Try the new fullscreen renderer\?\s*$[\s\S]*^\s*(?:❯\s*)?1\.\s+Yes, try it\s*\n\s*(?:❯\s*)?2\.\s+Not now\s*$(?![\s\S]*^\s*(?:❯\s*)?3\.)[\s\S]*^\s*enter to confirm · esc to cancel\s*$/m,
      ],
    },
    {
      id: CLAUDE_LIMIT_MENU,
      title: 'What do you want to do?',
      match: [
        /^\s*(?:❯\s*)?(?:\d\.\s+)?(?:Stop and wait|Wait) for limit to reset\s*$[\s\S]*^\s*enter to confirm · esc to (?:cancel|exit)\s*$/im,
      ],
    },
  ],
});

/** The `tui` setting value of Claude Code's classic, main-screen renderer. */
export const CLAUDE_CLASSIC_RENDERER = 'default';

/** The user settings file in Claude Code's config directory. */
export const CLAUDE_USER_SETTINGS = 'settings.json';

/**
 * The settings seeded in a config directory Vespiary owns, so no startup
 * dialog holds the orchestrator back: a theme, which the first-run theme
 * picker otherwise asks for ("dark" is what Claude Code uses once setup is
 * done and none is set), and the classic renderer, which the guard and the
 * chat view read and which, saved, keeps the fullscreen offer away.
 */
export const CLAUDE_SEED_SETTINGS = Object.freeze({
  theme: 'dark',
  tui: CLAUDE_CLASSIC_RENDERER,
});

/** The most a status line command reads of its input. */
export const STATUS_LINE_INPUT_MAX = 1024 * 1024;
