import type { Readable, Writable } from 'node:stream';
import type { styleText } from 'node:util';

import type { SeedReport, SeedServices } from '#config/types.d.ts';
import type { AGENTS } from '#providers/install-plan.mjs';
import type { LocalRuntimeStatus } from '#providers/types.d.ts';
import type { NodeCapability, Services } from '#services/types.d.ts';

import type { SERVICE_KINDS } from './constants.mjs';
import type { SetupCode } from './init/types.d.ts';
import type { reviewKinds } from './terms.mjs';

/** Everything the CLI touches outside its own process, so tests can run commands in-process. */
export interface Io {
  stdin: Readable & { isTTY?: boolean };
  stdout: Writable & { isTTY?: boolean; columns?: number };
  stderr: Writable & { isTTY?: boolean; columns?: number };
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** Overrides TTY detection for prompts. */
  interactive?: boolean;
  /** Ends the process at once; `bin/vespiary.mjs` passes `process.exit`. */
  exit?: (code: number) => void;
}

export type StyleFormat = Parameters<typeof styleText>[0];

/** A formatter `Output.table` applies to a cell value by name. */
export type ColumnFormat = 'time' | 'bytes' | 'percent' | 'yesNo' | 'flag';

export interface Column {
  /** The header (upper-cased) when there is no label, and the row field read by default. */
  key: string;
  label?: string;
  /** The row field to read, when it differs from `key`. */
  from?: string;
  /** Computes the cell from the whole row instead of reading a field. */
  get?: (row: any) => unknown;
  format?: ColumnFormat | 'said';
  align?: 'left' | 'right';
  /** Cells longer than this are cut; with the format `said`, in words. */
  max?: number;
}

/** The CLI's single output layer: human text (colored only on a TTY) or stable JSON with `--json`. */
export interface Output {
  json: boolean;
  style(
    format: StyleFormat,
    text: string,
    stream?: NodeJS.WritableStream
  ): string;
  line(text?: string): void;
  /** With `--json` prints `data`; otherwise runs the human renderer (or prints `data` as YAML). */
  result<T>(data: T, human?: (data: T) => void): void;
  yaml(value: unknown, shown?: (text: string) => string): void;
  success(text: string): void;
  info(text: string): void;
  warn(text: string): void;
  error(text: string): void;
  table(
    rows: any[],
    columns: readonly Column[],
    options?: { empty?: string }
  ): void;
  /** Aligned `key: value` lines. */
  pairs(pairs: [string, unknown][]): void;
}

export interface PromptOption<V extends string> {
  value: V;
  label?: string;
  hint?: string;
}

/** @clack/prompts bound to the CLI's streams, with Ctrl-C turned into exit code 130. */
export interface Prompter {
  intro(title: string): void;
  outro(message: string): void;
  note(message: string, title?: string): void;
  info(message: string): void;
  warn(message: string): void;
  text(options: {
    message: string;
    initialValue?: string;
    placeholder?: string;
    validate?: (value: string | undefined) => string | undefined;
  }): Promise<string>;
  password(options: {
    message: string;
    validate?: (value: string | undefined) => string | undefined;
  }): Promise<string>;
  confirm(options: {
    message: string;
    initialValue?: boolean;
  }): Promise<boolean>;
  select<V extends string>(options: {
    message: string;
    options: PromptOption<V>[];
    initialValue?: V;
  }): Promise<V>;
  multiselect<V extends string>(options: {
    message: string;
    options: PromptOption<V>[];
    initialValues?: V[];
    required?: boolean;
  }): Promise<V[]>;
}

/** Where the daemon is reached: its local unix socket, or a remote node over HTTP(S). */
export type Target =
  | { kind: 'socket'; socket: string; timeoutMs?: number }
  | { kind: 'http'; url: string; token: string | null };

export type Query = Record<
  string,
  string | number | boolean | string[] | undefined | null
>;

export interface RequestOptions {
  query?: Query;
  /** Sent as JSON. */
  body?: unknown;
  /** Sent as is, as `application/octet-stream` (file uploads). */
  raw?: Uint8Array<ArrayBuffer>;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export interface SseEvent {
  event: string;
  id: string | undefined;
  data: string;
}

/** Thin JSON client for `/api/v1` over the unix socket or HTTP(S). */
export interface Client {
  target: Target;
  describe(): string;
  /** Sends a request to an absolute server path, e.g. `/healthz`. */
  send(
    method: string,
    path: string,
    options?: RequestOptions
  ): Promise<Response>;
  /** Sends a request under `/api/v1` and decodes the answer, throwing on errors. */
  request(method: string, path: string, options?: RequestOptions): Promise<any>;
  get(path: string, query?: Query): Promise<any>;
  post(
    path: string,
    body?: unknown,
    options?: Omit<RequestOptions, 'body'>
  ): Promise<any>;
  patch(
    path: string,
    body: unknown,
    options?: Omit<RequestOptions, 'body'>
  ): Promise<any>;
  put(
    path: string,
    body: unknown,
    options?: Omit<RequestOptions, 'body'>
  ): Promise<any>;
  delete(path: string): Promise<any>;
  /** `GET /healthz`: true when the daemon answers. */
  healthy(): Promise<boolean>;
  /** Yields the events of an SSE stream under `/api/v1` until the server ends it or `signal` aborts. */
  stream(
    path: string,
    options?: { query?: Query; signal?: AbortSignal }
  ): AsyncGenerator<SseEvent>;
}

/** Options every command that talks to a daemon accepts. */
export interface TargetOptions {
  url?: string;
  token?: string | true;
  socket?: string;
  home?: string;
  config?: string;
}

export interface CommandContext {
  io: Io;
  out: Output;
  /** The command's parsed options. */
  opts: Record<string, any>;
  /** Connects lazily (socket or `--url`). */
  client(): Promise<Client>;
  prompt: Prompter;
  interactive: boolean;
  /** Asks unless `--yes`; throws when declined or not on a terminal. */
  confirm(question: string): Promise<void>;
}

export type Handler = (ctx: CommandContext, ...args: any[]) => Promise<void>;

/** A settings section as `GET /settings/<section>` returns it. */
export interface SettingsEntry {
  section: string;
  value: any;
  version: number;
  updatedAt: number | null;
  updatedBy: string | null;
  /** Set when a newer version stored it: `value` holds the defaults. */
  unreadable?: true;
}

export interface ExportOptions {
  /** Keep `secret:<id>` refs, which only this instance can resolve. */
  withSecretRefs?: boolean;
  warn?: (text: string) => void;
}

/** The subset of `Services` that `applySeed` uses, implemented over the REST API. */
export type ApiServices = SeedServices & {
  settings: Pick<Services['settings'], 'entry' | 'get' | 'update'>;
};

export type AgentName = keyof typeof AGENTS;

export interface AgentRequest {
  name: AgentName;
  /** `latest` or an exact version. */
  version: string;
}

export type InstallMethod = 'npm' | 'native';

export interface InstallStep {
  agent: AgentName;
  method: InstallMethod;
  command: string;
  args: string[];
  /** The installer URL of a native install. */
  script: string | null;
  /** Where the binary lands. */
  binDir: string;
}

export interface InstallResult {
  agent: AgentName;
  method: InstallMethod;
  ok: boolean;
  /** `<binary> --version` after installing. */
  version: string | null;
  binary: string | null;
  error?: string;
  /** How to authenticate it next. */
  login: string;
}

export type ServiceScope = 'user' | 'system';

export type ServiceKind = (typeof SERVICE_KINDS)[number];

/** The `listen` setting, which vespiary.socket follows. */
export interface ListenAddress {
  host: string;
  port: number;
}

export interface ServiceOptions {
  settingsSeed?: { executor?: unknown; swarm?: unknown };
  scope: ServiceScope;
  /** Where the daemon listens: vespiary.socket binds it. */
  listen: ListenAddress;
  /** Returns the unit instead of writing it. */
  print?: boolean;
  start?: boolean;
  /** System units: the account the daemon runs as. */
  user?: string;
  home: string;
  /** Only when it is not `$VESPIARY_HOME/config.yaml`. */
  configFile?: string | null;
  env: NodeJS.ProcessEnv;
  /** For tests: the machine's resolver configuration. */
  resolvConf?: string;
}

export interface SystemctlResult {
  ok: boolean;
  steps: string[];
  detail?: string;
}

export interface ServiceResult {
  scope: ServiceScope;
  path: string;
  unit: string;
  file: 'printed' | 'created' | 'updated' | 'unchanged';
  /** vespiary.socket; null when `listen.host` is not an IP literal. */
  socket: {
    path: string;
    unit: string;
    file: 'printed' | 'created' | 'updated' | 'unchanged';
  } | null;
  systemctl: SystemctlResult | null;
  hints: string[];
}

export interface UnitOptions {
  scope: ServiceScope;
  /** VESPIARY_HOME. */
  home: string;
  /** Only when it is not `$VESPIARY_HOME/config.yaml`. */
  configFile?: string | null;
  /** System units: the account the daemon runs as. */
  user?: string;
  /** That account's home (for PATH); default: the current user's. */
  userHome?: string;
  /** Default: this Node binary. */
  nodePath?: string;
  /** Default: this package's bin/vespiary.mjs. */
  entry?: string;
  /** PATH for the daemon (agent CLIs, git, tmux). */
  path?: string;
  /** System units: runs jobs as this user (its launcher socket must be installed). */
  agentUser?: string | null;
  /** Requires vespiary.socket, which holds the listen address. */
  socket?: boolean;
}

export type { AgentUnitOptions } from './agent-unit-types.d.ts';

export interface Check {
  id: string;
  label: string;
  /** `info`: worth knowing, nothing to fix. */
  status: 'ok' | 'warn' | 'fail' | 'info' | 'skip';
  detail: string;
  data?: Record<string, unknown>;
}

export interface DetectResult {
  installed: boolean;
  version?: string;
  authenticated?: boolean;
  detail?: string;
  /** Why the CLI could not be started, e.g. `ENOENT` or `EACCES` */
  errorCode?: string;
  /** A local model runtime: whether its server answers */
  local?: LocalRuntimeStatus;
}

/** What `doctor` learns from a running daemon besides its status. */
export interface DaemonRuntime {
  channels: any[] | null;
  accounts: any[];
  executor: any;
  /** `GET /providers`: detection as the daemon runs it, or null. */
  providers?: any;
}

export type ClusterMode = 'standalone' | 'member' | 'satellite';

export type Listen = ListenAddress;

/** Omit fallbacks to leave the current order alone. */
export type FallbackOptions = { fallbacks?: string[] | 'auto' };

export interface ProviderChoice {
  provider: string;
  model: string | null;
}

/** The optional `init:` mapping of an init file. */
export interface InitSection {
  nonInteractive?: boolean;
  installAgents?: string[];
  service?: ServiceKind;
  owner?: { name: string; identities?: Record<string, string[]> };
}

export interface InitFile {
  path: string;
  /** Raw bootstrap config (validated), without `init`. */
  bootstrap: Record<string, any>;
  init: InitSection;
}

export interface ChannelInput {
  id: string;
  platform: 'whatsapp' | 'telegram' | 'discord' | 'slack';
  /** Plaintext, stored encrypted by the settings service. */
  secrets: Record<string, string>;
  group: string | null;
}

export interface InitInput {
  reviews?: Awaited<ReturnType<typeof reviewKinds>>;
  home?: string;
  file?: InitFile | null;
  listen?: Listen;
  store?: { driver: 'sqlite' | 'postgres'; url: string | null };
  cluster?: ClusterMode;
  nodeName?: string;
  labels?: string[];
  capacity?: number;
  /** What the node does; undefined leaves the default (`agents` on Linux). */
  capabilities?: NodeCapability[];
  join?: { url: string; token: string; insecure?: boolean };
  orchestrator?: ProviderChoice;
  swarm?: ProviderChoice;
  maxJobs?: number;
  name?: string;
  publicUrl?: string;
  projects: Record<string, unknown>[];
  people: Record<string, unknown>[];
  accounts: Record<string, unknown>[];
  channels: ChannelInput[];
  /** Undefined when neither a flag nor the init file says; `[]` is "none". */
  installAgents?: AgentRequest[];
  agentMethod?: InstallMethod;
  /** Undefined when neither a flag nor the init file says. */
  service?: ServiceKind;
  /** Overwrites existing projects, people, accounts and seeded settings. */
  force?: boolean;
}

/** What seeding changed, and what it left alone because it already existed. */
export interface SeedOutcome {
  seeded: SeedReport;
  /** Sections changed by flags. */
  settings: string[];
  kept: string[];
}

export interface InitReport {
  home: string;
  configFile: string;
  config: 'created' | 'updated' | 'unchanged';
  masterKey: { file: string | null; created: boolean };
  nodeId: string;
  mode: ClusterMode;
  /** How seeding reached the data: directly, or through a running daemon. */
  via: 'store' | 'daemon' | 'none';
  migrations: string[];
  seeded: SeedReport;
  /** Sections changed by flags. */
  settings: string[];
  channels: string[];
  setupCode: SetupCode | null;
  wizard?: {
    step: string | null;
    completedAt: number | null;
    completedBy: string | null;
  };
  setupCompleted: boolean;
  dashboardUrl: string;
  agents: InstallResult[];
  service: ServiceResult | null;
  daemonRunning: boolean;
  warnings: string[];
  next: string[];
}

/** One node of the visible command tree, as shell completion sees it. */
export interface CommandNode {
  /** Space-separated command path ('' for the root). */
  path: string;
  /** Subcommand names and aliases. */
  commands: string[];
  /** Long and short flags. */
  options: string[];
}

export type * from './gpu/types.d.ts';
