import { capabilities } from '../utils.mjs';

/**
 * OpenAI Codex CLI flags, checked against codex-rs/exec/src/cli.rs,
 * codex-rs/utils/cli/src/shared_options.rs and
 * https://learn.chatgpt.com/docs/developer-commands (2026-12). `--json`, `-o`,
 * `--skip-git-repo-check` and `-m` are global on `exec`, so they also apply to
 * `exec resume`.
 */
export const CODEX_FLAGS = Object.freeze({
  exec: 'exec',
  resume: 'resume',
  resumeLast: '--last',
  json: '--json',
  sandbox: '--sandbox',
  cd: '-C',
  outputLastMessage: '-o',
  skipGitRepoCheck: '--skip-git-repo-check',
  model: '-m',
  config: '-c',
  addDir: '--add-dir',
  askForApproval: '--ask-for-approval',
  stdinPrompt: '-',
});

/** Config keys passed with `-c key=value` (values are TOML). */
export const CODEX_CONFIG_KEYS = Object.freeze({
  networkAccess: 'sandbox_workspace_write.network_access',
  mcpUrl: 'mcp_servers.vespiary.url',
  mcpBearerEnv: 'mcp_servers.vespiary.bearer_token_env_var',
  approvalPolicy: 'approval_policy',
});

/** The variable Codex reads the MCP bearer token from. */
export const CODEX_TOKEN_ENV = 'VESPIARY_TOKEN';

/** The TUI's approval policy: it asks before what its sandbox would block. */
export const CODEX_TUI_APPROVAL = 'on-request';

/**
 * `codex exec`'s approval policy. Nobody can answer it, so it would reject
 * every request it asks; Vespiary gates jobs with its own approvals and the
 * sandbox instead.
 */
export const CODEX_EXEC_APPROVAL = 'never';

/** Flags that set the approval policy, dropped from `extraArgs` for exec. */
export const CODEX_APPROVAL_FLAGS = Object.freeze(['-a', '--ask-for-approval']);

export const CODEX_CAPABILITIES = capabilities({
  orchestrator: true,
  swarm: true,
  headless: true,
  interactive: true,
  sandbox: true,
  mcp: true,
});

export const CODEX_CREDENTIAL_ENV = Object.freeze([
  'CODEX_API_KEY',
  'OPENAI_API_KEY',
  'CODEX_HOME',
]);

export const CODEX_PANE_HINTS = Object.freeze({
  composer: /** @type {const} */ ('codex'),
  busy: [
    /^\s*• [^()\n]+\(\d+[smh]\b[^()\n]*\besc to (?:interrupt|cancel)\)\s*$/imu,
    /^\s*(?:esc to (?:interrupt|cancel)|(?:• )?Working \(\d+[smh][^\n]*\))\s*$/imu,
  ],
  ready: [/\d+% context left/i, /^\s*›\s*$/m],
  dialog: [
    /^\s*Would you like to (run|make|grant|send input)\b/m,
    /^\s*Do you want to approve network access/m,
    /^\s*(?:›\s*)?\d+\. No, and tell Codex what to do differently/m,
    /^\s*(?:›\s*)?\d+\. No, continue without (running it|permissions)/m,
  ],
  // "■ You've hit your usage limit. Upgrade to Pro (…) or try again in 2 days
  // 3 hours 5 minutes."
  limited: [
    /^■\s+(?:You've|You have) (?:hit|reached) your\b.*\blimit\b/i,
    /^■\s+.*\b(?:usage limit|quota exceeded|exceeded your (?:current )?quota)\b/i,
  ],
  prompt: [/^› \S/],
  reply: [/^\s*[•■⚠]/],
  failed: [/^■/, /^(?:[•■⚠]\s*)?stream disconnected\b/i],
  // Its onboarding: how to sign in, the browser step, and whether to trust
  // the working directory. Each pattern pairs a title with the screen's own
  // numbered options or step, so a reply that quotes it does not match.
  login: [
    /^\s*(?:[>›]\s*)?1\.\s+Sign in with ChatGPT[\s\S]*^\s*(?:[>›]\s*)?2\.\s+Provide your own API key/m,
    /^\s*Finish signing in via your browser/m,
  ],
  // Its error for a login it can no longer refresh (codex-rs/login, 2026-12).
  // Only the TUI's own error rows start with ■.
  signedOut: {
    footer: [],
    notice: [/^■ Your access token could not be refreshed\b/u],
    refusal: [],
  },
  setup: [
    /Do you trust the contents of this directory\?[\s\S]*^\s*(?:[>›]\s*)?\d\.\s+No, quit/m,
    /^\s*(?:[>›]\s*)?\d\.\s+Yes, allow Codex to work in this folder without asking for approval/m,
  ],
});
