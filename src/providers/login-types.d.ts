import type { Account, AccountTestResult } from '#services/types.d.ts';

import type { AuthKind, DetectResult, ProviderAdapter } from './types.d.ts';

/**
 * How a guided sign-in reads the CLI: `device` shows a link and a code and
 * the CLI polls by itself, `paste` shows a link and waits for the code the
 * browser shows, `token` is a paste flow that prints a long-lived token which
 * Vespiary stores as the account's secret.
 */
export type LoginFlowKind = 'device' | 'paste' | 'token';

/** The session owns the staged login until verification or cancellation. */
export interface LoginVerification {
  verify(stage: string): Promise<boolean>;
  active(): boolean;
}

/** One guided sign-in a provider's CLI supports. */
export interface LoginFlow {
  method: string;
  label: string;
  /** Arguments after the provider's command */
  args: string[];
  kind: LoginFlowKind;
  /** The account kind it signs in */
  authKind: AuthKind;
  /** Whether the CLI needs a terminal (run in tmux) instead of pipes */
  tty: boolean;
  /** Hosts a verification link may point at; any other link is ignored */
  urlHosts: string[];
  exactHost?: boolean;
  /** Text the code follows (device flows), and the code itself */
  userCodeAfter?: RegExp;
  userCode?: RegExp;
  /** The prompt asking for the code the browser shows (paste flows) */
  pastePrompt?: RegExp;
  /** What a pasted code may look like */
  pasteCode?: RegExp;
  /** Without a success line, wait for a clean exit */
  success?: RegExp;
  /** The long-lived token a `token` flow prints */
  token?: RegExp;
  /** Configure the private home and return login-only environment overrides */
  prepare?: (home: string, stage: string) => Promise<Record<string, string>>;
  install?: (
    home: string,
    stage: string,
    output: string,
    verification: LoginVerification
  ) => Promise<void>;
  /** Known failure lines and the message shown for each */
  failures: { pattern: RegExp; message: string }[];
}

/** How a person signs the CLI in for a `cli_login` account. */
export interface LoginSpec {
  /** The hand-run login command's arguments */
  args: string[];
  note: string | null;
  /** Guided sign-ins, the default first; empty when only the hand-run works */
  flows: LoginFlow[];
  /** Why there is no guided sign-in, when `flows` is empty */
  unguided?: string;
}

/** What a sign-in's output showed so far. */
export interface LoginOutput {
  url: string | null;
  userCode: string | null;
  /** The CLI waits for a pasted code */
  wantsCode: boolean;
  succeeded: boolean;
  token: string | null;
  /** A known failure's message */
  failure: string | null;
}

/** A program a sign-in runs, in a terminal or on pipes. */
export interface LoginTerminal {
  /** Everything the program printed so far (bounded) */
  read(): Promise<string>;
  /** Types a line and presses Enter */
  writeLine(text: string): Promise<void>;
  /** Null while it runs, else its exit code (null code when killed) */
  exit(): Promise<{ code: number | null } | null>;
  stop(): Promise<void>;
  install?(verification: LoginVerification): Promise<void>;
  cleanup?(): Promise<void>;
}

export interface LoginTerminalOptions {
  /** A name unique among running sign-ins */
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  tty: boolean;
}

export type LoginTerminalFactory = (
  options: LoginTerminalOptions
) => Promise<LoginTerminal>;

export type LoginState =
  | 'starting'
  | 'waiting_for_user'
  | 'waiting_for_code'
  | 'verifying'
  | 'done'
  | 'failed'
  | 'expired'
  | 'cancelled';

/** A sign-in as its owner reads it. */
export interface LoginSessionView {
  id: string;
  accountId: string;
  provider: string;
  method: string;
  kind: LoginFlowKind;
  state: LoginState;
  /** While waiting: the link to open */
  url: string | null;
  /** While waiting on a device flow: the code to enter */
  userCode: string | null;
  startedAt: number;
  expiresAt: number;
  /** Why it failed, or the account test's detail when done */
  detail: string | null;
}

/**
 * The first sign-in of an account a node does not have yet: the account is
 * stored only once the sign-in worked.
 */
export interface FirstLogin {
  /** Refuses a home that is already there, before the CLI starts */
  prepare(): Promise<void>;
  /** Tests the login without a stored account */
  test(stage?: string): Promise<AccountTestResult>;
  /** Stores the account */
  save(): Promise<void>;
  /** Removes the home of a sign-in that ended any other way */
  discard(): Promise<void>;
}

/** Options for starting an account sign-in. */
export interface LoginStartOptions {
  /** The requested login method, when specified. */
  method?: string;
  /** The caller who will own the session. */
  owner: LoginOwner;
  /** The id a primary picked for it; one of its own otherwise */
  id?: string;
  first?: FirstLogin;
}

/** Who started a sign-in; only they may read or drive it. */
export interface LoginOwner {
  actor: string;
  personId?: string | null;
  tokenId?: string;
  via: string;
  /** The token or web session, so another session of the same person can't */
  key: string;
  /** Whether they may still sign accounts in, and what to store while they may */
  holds?: (store?: () => Promise<unknown>) => Promise<boolean>;
}

/** What tells whether a provider is signed in. */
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
