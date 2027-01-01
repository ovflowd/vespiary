import type { Account, AccountTestResult } from '#services/types.d.ts';

import type { LocalModel } from './local/types.d.ts';
import type { LoginSpec } from './login-types.d.ts';

export type { LocalModel } from './local/types.d.ts';
export type * from './login-types.d.ts';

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
  | 'thought'
  | 'tool'
  | 'result'
  | 'error'
  | 'notice'
  | 'session'
  /** The ACP bridge ran the CLI in the adapter's place, `message` says why */
  | 'fallback';

/**
 * One parsed line of a provider's JSON stream. Any event may also carry the
 * line's usage. `thought` is a piece of reasoning. `error` means the run failed; `notice` is a warning the CLI
 * printed while the run went on.
 */
export interface ProviderEvent {
  type: ProviderEventType;
  text?: string;
  /** Text: a piece of a message, which goes on in the next `chunk` */
  chunk?: boolean;
  /** Tool name */
  name?: string;
  /** Tool input */
  input?: unknown;
  /** Error or notice text */
  message?: string;
  /** Result: the run ended in an error */
  isError?: boolean;
  /** The provider reports successful completion through a usage event. */
  turnCompleted?: boolean;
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
  /**
   * Per-account config directory (CODEX_HOME, GROK_HOME, COPILOT_HOME,
   * CLAUDE_CONFIG_DIR)
   */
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
  /** Ollama, MLX: the model runtime on this node */
  local?: LocalRuntimeStatus;
}

/** What a local model runtime looks like from this node. */
export interface LocalRuntimeStatus {
  runtime: LocalRuntimeId;
  url: string;
  /** This platform can run the runtime at all (MLX: Apple silicon only) */
  supported: boolean;
  /** Its CLI is on PATH, or its server answers */
  installed: boolean;
  /** Its server answers at `url`, and Vespiary uses it */
  running: boolean;
  /** Why the server that answers at `url` is not used */
  refused?: string;
  version?: string;
  models: LocalModel[];
  /** The configured model is among `models` (null without one) */
  modelPulled: boolean | null;
}

export type LocalRuntimeId = 'ollama' | 'mlx';

/** How Vespiary finds and talks to one local runtime. */
export interface LocalRuntime {
  id: LocalRuntimeId;
  label: string;
  /** Default CLI, for detection */
  command: string;
  /** Where its server listens by default */
  defaultUrl: string;
  /** Arguments that exit 0 when the CLI works */
  probeArgs: string[];
  /** The probe prints the runtime's version (`--help` does not) */
  probeVersion: boolean;
  /** OpenCode provider id the models go under */
  opencodeProvider: string;
  /** The platforms it runs on, as `process.platform`-`process.arch` */
  platforms: string[] | null;
  /** Lists the models its server has */
  listModels: (url: string, fetcher: typeof fetch) => Promise<LocalModel[]>;
  /** The server's version, when it reports one */
  serverVersion: (
    url: string,
    fetcher: typeof fetch
  ) => Promise<string | undefined>;
  /** What to run to install it on this platform, for hints */
  installHint: string;
}

/** What local detection may be given instead of the real world. */
export interface LocalDetectDeps {
  fetch?: typeof fetch;
  platform?: string;
  arch?: string;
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
  effort?: string | null;
  mode?: JobMode;
  /** Commits name the agent, so the CLI is to add no co-author line of its own. */
  noCoAuthor?: boolean;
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
  /** A job on a node with an agent user. */
  isolated?: boolean;
  /** Runs inside a disposable, write-confined Git export. */
  reviewExport?: boolean;
  /** Review jobs can also be requested without a parent export. */
  review?: boolean;
  /** Literal shell commands derived from project checks and package scripts. */
  checkCommands?: string[];
  /** Checkout to inspect before a review export exists. */
  instructionCwd?: string;
  /** The instructions a review may follow, below `cwd`. Never read from the reviewed commit. */
  instructionFiles?: string[];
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
  /**
   * The CLI's own sandbox is off: run it only in the executor's bubblewrap,
   * which may write what this job's sandbox would
   */
  confined?: boolean;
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
  composer?: 'codex' | 'claude';
  busy: RegExp[];
  /**
   * A row under the input box that shows only while the CLI works. A provider
   * that sets it draws `busy` right above the box, so neither counts elsewhere.
   */
  busyFooter?: RegExp[];
  /** The line that ends a turn. */
  done?: RegExp[];
  /** The row under a message that waits for the running turn. */
  queued?: RegExp[];
  /** What the empty input box shows while messages wait. */
  queuedPrompt?: RegExp[];
  ready: RegExp[];
  dialog: RegExp[];
  /** The first line of a usage-limit notice in a reply. */
  limited: RegExp[];
  /** A prompt the CLI took (in its history, not the input box). */
  prompt: RegExp[];
  /** The first line of the CLI's reply to a prompt. */
  reply: RegExp[];
  /** A provider error that cannot confirm delivery. */
  failed?: RegExp[];
  /** A sign-in screen: the CLI has no usable login. */
  login: RegExp[];
  /**
   * How a CLI that keeps its input prompt says it is signed out: a row of the
   * footer under a framed prompt, a notice at the left margin with a marker no
   * reply has, or one that shares a tool output's marker (`refusal`), which
   * counts only right under the message it answers.
   */
  signedOut?: { footer: RegExp[]; notice: RegExp[]; refusal: RegExp[] };
  /** A first-run screen: theme, security notes, folder trust, API key. */
  setup: RegExp[];
  /**
   * The key help only a select dialog shows ("enter to confirm · esc to
   * cancel"). A provider that sets it has select dialogs Vespiary recognizes,
   * the ones no other pattern knows included, and never answers.
   */
  select?: RegExp[];
  /**
   * What only a dialog asking a human something shows: permission and plan
   * approval wording, a question tool's markers. A preview there can quote
   * any screen, so while one matches no known prompt is read from the pane.
   */
  question?: RegExp[];
  /** Select prompts the provider names, so an alert can say what they are. */
  prompts?: PromptHint[];
}

/** A select prompt a provider names. Vespiary recognizes it, never answers it. */
export interface PromptHint {
  /** Names it in logs and tests. */
  id: string;
  /** Its title, for the alert, as the title can scroll out of the pane. */
  title: string;
  /** One of them matches the live tail while it shows. */
  match: RegExp[];
  /** Its options, for the alert when the selected one is out of sight. */
  options?: string[];
  /** The first-run screen it is, if it is one. */
  screen?: SetupScreen;
}

/** A first-run or sign-in screen the orchestrator cannot get past alone. */
export type SetupScreen = 'login' | 'setup';

/** What an adapter needs to prepare the orchestrator's interactive session. */
export interface InteractiveSeed {
  /** The session's working directory: the orchestrator's own. */
  cwd: string;
  /** The session's environment, which says where the CLI keeps its config. */
  env: Record<string, string>;
  /** VESPIARY_HOME: config directories under it are Vespiary's own. */
  vespiaryHome: string;
}

/** A usage limit a provider reported, and when it resets if it said. */
export interface UsageLimit {
  text: string;
  resetsAt: number | null;
}

export type CredentialEnvFor = (
  authKind: string,
  secret: string | null,
  home: string | null,
  model?: string | null
) => Record<string, string>;

export type InvocationBuilder = (opts: BuildOptions) => Invocation;

/** One complete login, as a CLI's login file holds it. */
export interface StoredLogin {
  /** The same for the same tokens */
  key: string;
  /** When it runs out or was renewed, whichever the file says: later is newer */
  time: number | null;
  /** The person and organisation it belongs to, when the file says */
  owner: string | null;
  /** All that `merge` takes from it */
  fields: Record<string, any>;
}

/** What a login file holds: its text, the JSON object in it, and the login when that is complete. */
export interface LoginFile {
  text: string;
  data: Record<string, unknown> | null;
  login: StoredLogin | null;
}

/** How to read and write the login a CLI renews. */
export interface StoredLoginShape {
  /** How far ahead of the clock a `time` can be */
  aheadMs: number;
  /** Null when the login is not complete */
  read: (file: Record<string, unknown>) => StoredLogin | null;
  /** The account's own file with another login of it, or null when that no longer fits */
  merge: (
    file: Record<string, unknown>,
    login: StoredLogin
  ) => Record<string, unknown> | null;
}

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
  /**
   * Local models: why no run may start or go on now, as the CLI connects to
   * the model server by itself; null when it may
   */
  serverProblem?: (settings: ProviderSettings) => Promise<string | null>;
  buildExec: InvocationBuilder;
  /**
   * Whether a read-write job's agent can run `git commit` under these
   * settings; true when absent
   */
  canCommit?: (settings: ProviderSettings) => boolean;
  buildInteractive: InvocationBuilder;
  buildHeadlessTurn?: InvocationBuilder;
  parseOutputLine: LineParser;
  /** A permanent provider failure, even when the CLI exited successfully. */
  configurationError?: (
    stderr: string,
    error: string | null,
    args: string[]
  ) => string | null;
  paneHints: PaneHints;
  /**
   * Records first-run answers for the orchestrator's own directory before its
   * interactive session starts, so the CLI does not stop on setup screens
   */
  seedInteractive?: (seed: InteractiveSeed) => Promise<void>;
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
   * The login its CLI renews in the login files. Absent when it never does, so
   * nothing a job writes to them comes back to the account home
   */
  storedLogin?: StoredLoginShape;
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
  /** Merged over the inline config, such as a local model provider */
  config?: Record<string, any>;
}

/** A provider that runs on OpenCode under its own model naming. */
export type OpencodePreset = Pick<
  OpencodeRun,
  'kind' | 'model' | 'parser' | 'config'
>;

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

export type TestResult = AccountTestResult;

export type AccountTester = (
  account: Account,
  credential: string | null,
  stage?: string
) => Promise<TestResult>;

export interface TesterDeps {
  node?: string;
  fetch?: typeof fetch;
  /** VESPIARY_HOME */
  home: string;
  /** Current `providers` settings section */
  providers: () => Promise<Record<string, ProviderSettings>>;
  env?: NodeJS.ProcessEnv;
}
