import type { Account } from '#services/types.d.ts';

/** What an adapter can do; `capabilitiesFor` narrows it for a configuration. */
export interface Capabilities {
  /** Can coordinate: tool calling plus MCP, long-lived (tmux) or headless turns */
  orchestrator: boolean;
  /** Can run a coding job unattended */
  swarm: boolean;
  /** Has a non-interactive mode with a JSON event stream */
  headless: boolean;
  /** Has a TUI that can live in tmux */
  interactive: boolean;
  /** Supports a PreToolUse-style command hook (the Vespiary gate) */
  hooks: boolean;
  /** Has its own OS-level sandbox */
  sandbox: boolean;
  /** Can call tools of a remote (Streamable HTTP) MCP server */
  mcp: boolean;
}

/** Spend of one model, normalised across providers. */
export interface UsageEntry {
  model: string | null;
  /** Uncached input */
  inputTokens: number;
  /** Every generated token, reasoning included */
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** The reasoning part of `outputTokens` */
  reasoningTokens: number;
  costUsd: number | null;
}

/**
 * `partial` usage is per model response (summed, deduplicated by `id`); a
 * `total` replaces all partials, because some CLIs repeat the whole run's
 * spend at the end.
 */
export interface UsageReport {
  scope: 'partial' | 'total';
  id?: string;
  entries: UsageEntry[];
}

/**
 * One usage window of a subscription as a run reported it: `session` is the
 * rolling ~5-hour window, `weekly` the 7-day one, `weekly_opus` and
 * `weekly_sonnet` Claude's per-model weekly buckets.
 */
export interface UsageWindow {
  kind: string;
  /** 0-100, above 100 when usage ran past the cap; null when not reported */
  usedPercent: number | null;
  /** When the window resets, in ms; null when not reported */
  resetsAt: number | null;
  windowMinutes: number | null;
}

/** A usage window with when it was seen. */
export interface ObservedWindow extends UsageWindow {
  observedAt: number;
}

export type ProviderEventType =
  | 'usage'
  | 'limits'
  | 'text'
  | 'tool'
  | 'result'
  | 'error'
  | 'notice'
  | 'session';

/**
 * One parsed line of a provider's JSON stream. Any event may also carry the
 * line's usage. `error` means the run failed; `notice` is a warning the CLI
 * printed while the run went on.
 */
export interface ProviderEvent {
  type: ProviderEventType;
  text?: string;
  /** Tool name */
  name?: string;
  /** Tool input */
  input?: unknown;
  /** Error or notice text */
  message?: string;
  /** Result: the run ended in an error */
  isError?: boolean;
  sessionId?: string;
  model?: string;
  usage?: UsageReport;
  /** `limits`: the usage windows the CLI reported */
  windows?: UsageWindow[];
}

/** Parses one line of a provider's output stream. */
export type LineParser = (line: string) => ProviderEvent | null;

/** The Vespiary MCP server a run talks to. */
export interface McpTarget {
  /** Full MCP endpoint, e.g. http://127.0.0.1:7700/mcp */
  url: string;
  /** Bearer token (agent or orchestrator role) */
  token: string;
}

export type AuthKind = 'api_key' | 'oauth_token' | 'cli_login';

export interface AccountCredential {
  id: string;
  authKind: AuthKind;
  secret: string | null;
  /** Per-account config directory (CODEX_HOME, GROK_HOME, CLAUDE_CONFIG_DIR) */
  home: string;
}

export interface DetectResult {
  installed: boolean;
  version?: string;
  authenticated?: boolean;
  detail?: string;
  /** Why the CLI could not be started, e.g. `ENOENT` or `EACCES` */
  errorCode?: string;
  /** Grok: which backend `via: auto` resolved to */
  via?: GrokBackend;
}

/** A provider's `providers.<id>` settings section. */
export type ProviderSettings = Record<string, any>;

export interface DetectOptions {
  command?: string;
  env?: Record<string, string>;
  settings?: ProviderSettings;
  allProviders?: Record<string, ProviderSettings>;
}

export interface BuildOptions {
  cwd: string;
  /** This provider's `providers.<id>` settings section */
  settings: ProviderSettings;
  /** Every `providers.*` section (presets read OpenCode's command) */
  allProviders?: Record<string, ProviderSettings>;
  model?: string | null;
  mode?: JobMode;
  promptFile?: string;
  resultFile?: string;
  /** Interactive/headless: text of the first message */
  initialPrompt?: string;
  /** Headless turn: session to resume */
  sessionId?: string;
  /** Interactive: continue the last conversation in `cwd` */
  resume?: boolean;
  mcp?: McpTarget | null;
  /** Argv of the PreToolUse gate hook (claude), or null */
  gateCommand?: string[] | null;
  /** How long the gate may wait for a human approval (hook timeout) */
  approvalTimeoutSec?: number;
  /** Where config files for this run go (job dir, orchestrator dir) */
  filesDir?: string;
  /** Extra writable directories (shared git dir, scratch) */
  writableRoots?: string[];
  account?: AccountCredential | null;
  detected?: DetectResult | null;
  /**
   * Interactive Claude Code: a status line command (`status-line-entry.mjs`)
   * that saves the usage windows it is given to `file`
   */
  statusLine?: { argv: string[]; file: string } | null;
}

export interface FileToWrite {
  path: string;
  content: string;
  mode: number;
  /** Leave an existing file alone (shared per-account config) */
  onlyIfMissing?: boolean;
}

export interface Invocation {
  command: string;
  args: string[];
  /** Provider-specific variables only; the caller adds the base env */
  env: Record<string, string>;
  /** Feed `promptFile` on stdin, or nothing */
  stdin: 'prompt' | 'ignore';
  /** To write (atomically) before launching */
  files: FileToWrite[];
  /** Adapter id whose `parseOutputLine` reads the stream */
  parser: string;
}

/** Which kind of run a builder makes. */
export type RunKind = 'exec' | 'interactive' | 'headless';

export type JobMode = 'rw' | 'ro';

export type Role = 'orchestrator' | 'swarm' | 'review';

export interface RoleQuery {
  role: Role;
  model?: string | null;
  settings: ProviderSettings;
  mode?: 'tmux' | 'headless';
  jobMode?: JobMode;
  /** What detection found, when known: it settles Grok's `via: auto` */
  detected?: DetectResult | null;
}

/** A role query against the whole `providers` settings section. */
export type ProvidersRoleQuery = Omit<RoleQuery, 'settings'> & {
  providers: Record<string, ProviderSettings>;
};

export interface PaneHints {
  busy: RegExp[];
  ready: RegExp[];
  dialog: RegExp[];
  /** The first line of a usage-limit notice in a reply. */
  limited: RegExp[];
  /** A prompt the CLI took (in its history, not the input box). */
  prompt: RegExp[];
  /** The first line of the CLI's reply to a prompt. */
  reply: RegExp[];
}

/** A usage limit a provider reported, and when it resets if it said. */
export interface UsageLimit {
  text: string;
  resetsAt: number | null;
}

/** How a person signs the CLI in for a `cli_login` account. */
export interface LoginSpec {
  args: string[];
  note: string | null;
}

export type CredentialEnvFor = (
  authKind: string,
  secret: string | null,
  home: string | null,
  model?: string | null
) => Record<string, string>;

export type InvocationBuilder = (opts: BuildOptions) => Invocation;

export interface ProviderAdapter {
  id: string;
  label: string;
  /** Best case; `capabilitiesFor` narrows it for a configuration */
  capabilities: Capabilities;
  capabilitiesFor: (
    settings: ProviderSettings,
    detected?: DetectResult | null
  ) => Capabilities;
  /** Null when the role is fine, else why it is refused */
  checkRole: (query: RoleQuery) => string | null;
  detect: (opts: DetectOptions) => Promise<DetectResult>;
  buildExec: InvocationBuilder;
  /**
   * Whether a read-write job's agent can run `git commit` under these
   * settings; true when absent
   */
  canCommit?: (settings: ProviderSettings) => boolean;
  buildInteractive: InvocationBuilder;
  buildHeadlessTurn?: InvocationBuilder;
  parseOutputLine: LineParser;
  paneHints: PaneHints;
  credentialEnv: string[];
  credentialEnvFor: CredentialEnvFor;
  /** File name the orchestrator prompt goes into (CLAUDE.md, AGENTS.md) */
  instructionsFile: string;
  /**
   * A resumed headless turn reports the whole session's spend so far, not the
   * turn's own (see `usageSince`)
   */
  sessionUsage?: boolean;
  /**
   * Files in the account home that hold the CLI's login: all an isolated
   * job's own home gets of it, and all it returns
   */
  loginFiles: string[];
  /**
   * How a person signs the CLI in for a `cli_login` account (run with
   * `credentialEnvFor('cli_login', …)` set), or null when the provider has no
   * CLI login
   */
  login: LoginSpec | null;
  /**
   * Usage windows the CLI wrote to its own files (Codex's session logs) under
   * the run's environment, for CLIs that do not print them in their stream
   */
  readUsageWindows?: (env: Record<string, string>) => Promise<ObservedWindow[]>;
}

export type GrokBackend = 'cli' | 'opencode';

/** What a run through OpenCode needs beyond the build options. */
export interface OpencodeRun {
  kind: RunKind;
  command: string;
  /** `provider/model` */
  model: string | null;
  parser: string;
  extraArgs: string[];
  /** Non-secret provider env from settings */
  env: Record<string, string>;
}

/** A provider that runs on OpenCode under its own model naming. */
export interface OpencodePreset {
  kind: RunKind;
  /** `provider/model` */
  model: string | null;
  parser: string;
}

export interface OpencodeConfigInput {
  version?: string;
  model?: string | null;
  mcp?: McpTarget | null;
  mode?: JobMode;
}

export interface DetectorOptions {
  ttlMs?: number;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  getProvider?: (id: string) => ProviderAdapter;
}

/** Where a provider's login on this node comes from. */
export interface LoginStatus {
  /** Undefined when the CLI does not report its login state */
  authenticated: boolean | undefined;
  /** The CLI's default home, an enabled account, or none */
  via: 'default' | 'account' | null;
  account: { id: string; label: string } | null;
  /** Login account homes on this node that were probed */
  checked: number;
}

export interface LoginOptions {
  adapter: ProviderAdapter;
  /** Detection with the CLI's default home */
  detected: DetectResult;
  /** Every account; only the provider's enabled ones count */
  accounts: Account[];
  /** VESPIARY_HOME, where login accounts keep their homes */
  home: string;
  /** Detects again with an account's credential variables added */
  detectWith: (env: Record<string, string>) => Promise<DetectResult>;
}

export interface StatusOptions {
  /** Every account; only the provider's enabled ones count */
  accounts: Account[];
  /** VESPIARY_HOME */
  home: string;
  force?: boolean;
  /** A forced look still reuses a status younger than this; default 0 */
  refreshFloorMs?: number;
}

/** Detection whose `authenticated` counts the accounts, and the login. */
export interface ProviderStatus {
  detected: DetectResult;
  login: LoginStatus;
}

export interface Detector {
  detect: (
    id: string,
    providers: Record<string, ProviderSettings>,
    opts?: { force?: boolean }
  ) => Promise<DetectResult>;
  /** Detection plus whether the CLI or any account is logged in */
  status: (
    id: string,
    providers: Record<string, ProviderSettings>,
    opts: StatusOptions
  ) => Promise<ProviderStatus>;
  /** Forgets what was detected of a provider, or of every provider */
  invalidate: (id?: string) => void;
}

/** A model-list endpoint that verifies an API key without spending tokens. */
export interface KeyCheck {
  url: string;
  headers: (key: string) => Record<string, string>;
}

export interface TestResult {
  ok: boolean;
  detail?: string;
}

export type AccountTester = (
  account: Account,
  credential: string | null
) => Promise<TestResult>;

export interface TesterDeps {
  fetch?: typeof fetch;
  /** VESPIARY_HOME */
  home: string;
  /** Current `providers` settings section */
  providers: () => Promise<Record<string, ProviderSettings>>;
  env?: NodeJS.ProcessEnv;
}
