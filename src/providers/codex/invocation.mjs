import { invalid } from '#core/errors.mjs';

import { accountEnv, tomlString } from '../utils.mjs';
import {
  CODEX_APPROVAL_FLAGS,
  CODEX_CONFIG_KEYS,
  CODEX_EXEC_APPROVAL,
  CODEX_FLAGS,
  CODEX_TOKEN_ENV,
  CODEX_TUI_APPROVAL,
} from './constants.mjs';

/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { BuildOptions, Invocation, ProviderSettings } from '../types.d.ts' */

/**
 * The variables Codex reads an account's home and key from.
 *
 * @param {string} authKind - How the account authenticates
 * @param {string | null} secret - Its API key
 * @param {string | null} home - Its CODEX_HOME
 * @returns {Record<string, string>} The credential variables
 */
export const codexCredentialEnv = (authKind, secret, home) => {
  /** @type {Record<string, string>} */
  const env = home ? { CODEX_HOME: home } : {};
  // CODEX_API_KEY is the documented per-run key for `codex exec`; the TUI needs
  // `codex login --with-api-key` instead.
  if (authKind === 'api_key' && secret) {
    env.CODEX_API_KEY = secret;
  }

  return env;
};

/**
 * Whether a read-write job's agent can commit. Codex's sandbox keeps every
 * `.git` under a writable root read-only, and for a worktree also the gitdir
 * its `.git` file points to, so `git commit` fails on `index.lock` whatever
 * `--add-dir` grants. Its permission profiles can lift that, but they are
 * beta and replace `--sandbox`, so its agents leave the commit to Vespiary.
 *
 * @param {ProviderSettings} settings - Codex's settings
 * @returns {boolean} True only outside the sandbox
 */
export const codexCanCommit = settings =>
  settings.sandbox === 'danger-full-access';

/**
 * Codex's bubblewrap reads each folder above what it may write, which the agent
 * user of a node may not do in Vespiary's home. The executor's own sandbox
 * takes its place there. It shares the host's network, which Codex itself needs,
 * so it cannot keep the agent's commands off it.
 *
 * @param {BuildOptions} opts - The run's build options
 * @returns {boolean} Whether the executor confines this run
 * @throws {VespiaryError} E_INVALID, when the settings ask for no network
 */
const confinedByExecutor = ({ isolated, mode, settings }) => {
  if (!isolated || mode === 'ro' || settings.sandbox !== 'workspace-write') {
    return false;
  }
  if (!settings.networkAccess) {
    throw invalid(
      'Codex jobs that write cannot run without network access on a node with an agent user: turn on providers.codex.networkAccess'
    );
  }

  return true;
};

/**
 * Sandbox, working directory and, for `workspace-write`, network access and
 * extra writable roots.
 *
 * @param {BuildOptions} opts - The run's build options
 * @returns {string[]} The sandbox flags
 */
const sandboxFlags = opts => {
  const policy = opts.mode === 'ro' ? 'read-only' : opts.settings.sandbox;
  // A review of a private export always runs under the executor's own
  // bubblewrap, writable only in its scratch; Codex's inner sandbox cannot be
  // built inside it ("Read-only file system") and would confine nothing more.
  const sandbox =
    opts.reviewExport || confinedByExecutor(opts)
      ? 'danger-full-access'
      : policy;
  const args = [CODEX_FLAGS.sandbox, sandbox, CODEX_FLAGS.cd, opts.cwd];
  if (sandbox !== 'workspace-write') {
    return args;
  }

  const network = opts.settings.networkAccess ? 'true' : 'false';
  args.push(
    CODEX_FLAGS.config,
    `${CODEX_CONFIG_KEYS.networkAccess}=${network}`
  );

  const directories = (opts.writableRoots ?? []).flatMap(dir => [
    CODEX_FLAGS.addDir,
    dir,
  ]);

  return args.concat(directories);
};

/**
 * Flags and env shared by every kind of run. The MCP token goes in an env var
 * Codex is told the name of, never on argv.
 *
 * @param {BuildOptions} opts - The run's build options
 * @returns {{ args: string[], env: Record<string, string> }} The flags and the
 * run's env
 */
const commonFlags = opts => {
  const args = sandboxFlags(opts);
  if (opts.effort) {
    args.push(
      CODEX_FLAGS.config,
      `model_reasoning_effort=${tomlString(opts.effort)}`
    );
  }
  if (opts.model) {
    args.push(CODEX_FLAGS.model, opts.model);
  }

  /** @type {Record<string, string>} */
  const env = {
    ...opts.settings.env,
    ...accountEnv(codexCredentialEnv, opts.account),
  };
  if (opts.mcp) {
    args.push(
      CODEX_FLAGS.config,
      `${CODEX_CONFIG_KEYS.mcpUrl}=${tomlString(opts.mcp.url)}`,
      CODEX_FLAGS.config,
      `${CODEX_CONFIG_KEYS.mcpBearerEnv}=${tomlString(CODEX_TOKEN_ENV)}`
    );
    env[CODEX_TOKEN_ENV] = opts.mcp.token;
  }

  return { args, env };
};

/**
 * `extraArgs` without the flags that set an approval policy, with their
 * values: an exec run never asks.
 *
 * @param {string[]} args - The configured extra arguments
 * @returns {string[]} The arguments an exec run gets
 */
const withoutApprovalFlags = args => {
  const kept = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (CODEX_APPROVAL_FLAGS.includes(arg)) {
      index++;
    } else if (!CODEX_APPROVAL_FLAGS.some(flag => arg.startsWith(`${flag}=`))) {
      kept.push(arg);
    }
  }

  return kept;
};

/**
 * `codex exec --json` with the prompt on stdin, resuming a session when given
 * one.
 *
 * @param {BuildOptions} opts - The run's build options
 * @param {string | undefined} sessionId - Session to resume
 * @returns {Invocation} The invocation
 */
const execInvocation = (opts, sessionId) => {
  const common = commonFlags(opts);
  const args = [
    CODEX_FLAGS.exec,
    CODEX_FLAGS.json,
    CODEX_FLAGS.skipGitRepoCheck,
    ...common.args,
  ];
  if (opts.resultFile) {
    args.push(CODEX_FLAGS.outputLastMessage, opts.resultFile);
  }

  // After extraArgs: the last `-c` wins, and `-c` beats a profile and
  // config.toml.
  args.push(
    ...withoutApprovalFlags(opts.settings.extraArgs),
    CODEX_FLAGS.config,
    `${CODEX_CONFIG_KEYS.approvalPolicy}=${tomlString(CODEX_EXEC_APPROVAL)}`
  );

  if (sessionId) {
    args.push(CODEX_FLAGS.resume, sessionId);
  }

  args.push(CODEX_FLAGS.stdinPrompt);

  return {
    command: opts.settings.command,
    args,
    env: common.env,
    stdin: 'prompt',
    files: [],
    parser: 'codex',
    confined: confinedByExecutor(opts),
  };
};

/**
 * A swarm job: `codex exec --json`, its last message to the result file.
 *
 * @param {BuildOptions} opts - The job's build options
 * @returns {Invocation} The job's invocation
 */
export const buildCodexExec = opts => execInvocation(opts, opts.sessionId);

/**
 * One headless orchestrator turn, resuming its session by id.
 *
 * @param {BuildOptions} opts - The orchestrator's build options
 * @returns {Invocation} The turn's invocation
 */
export const buildCodexHeadlessTurn = opts =>
  execInvocation(opts, opts.sessionId);

/**
 * The orchestrator's TUI, which asks before what its sandbox would block.
 *
 * @param {BuildOptions} opts - The orchestrator's build options
 * @returns {Invocation} The TUI's invocation
 */
export const buildCodexInteractive = opts => {
  if (opts.account?.authKind === 'api_key') {
    throw new TypeError(
      "Codex's TUI does not read CODEX_API_KEY, so an API-key account cannot run it in tmux: use " +
        'orchestrator.mode headless, or a Codex account added with --cli-login'
    );
  }

  const common = commonFlags(opts);
  const args = [
    ...(opts.resume ? [CODEX_FLAGS.resume, CODEX_FLAGS.resumeLast] : []),
    ...common.args,
    CODEX_FLAGS.askForApproval,
    CODEX_TUI_APPROVAL,
    ...opts.settings.extraArgs,
  ];
  if (opts.initialPrompt) {
    args.push(opts.initialPrompt);
  }

  return {
    command: opts.settings.command,
    args,
    env: common.env,
    stdin: 'ignore',
    files: [],
    parser: 'codex',
  };
};
