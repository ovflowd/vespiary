import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { orchestratorLaunch } from '#config/provider-default.mjs';
import { missingCliMessage } from '#core/cli-missing.mjs';
import { invalid, unavailable } from '#core/errors.mjs';
import { minimalEnv } from '#core/process.mjs';
import { stripHomeWrites } from '#executor/home-writes.mjs';
import { accountCredential } from '#providers/accounts.mjs';
import { createDetector, detectorOf } from '#providers/detector.mjs';
import { describeReset } from '#providers/limits.mjs';
import { homeLogins } from '#providers/login-files.mjs';
import { adapterRoleProblem } from '#providers/roles.mjs';
import { GATE_CONFIG_FILE } from '#security/constants.mjs';
import { commandsOf, hookProblem } from '#security/deployed-hooks.mjs';
import { gateHookArgv } from '#security/gate.mjs';
import { hookEntry, hookPaths } from '#security/hook-entry.mjs';

import { resolveLogin, runsOnLogin } from './cli-login.mjs';
import { STATUS_LINE_FILE } from './constants.mjs';
import { orchestratorSpecs } from './instances.mjs';
import { buildInstructions, writeInstructions } from './prompt.mjs';

/** @import { Commands } from '#security/deployed-hooks.mjs' */
/** @import { Account } from '#services/types.d.ts' */
/** @import { OrchestratorRuntime } from './runtime.mjs' */
/** @import { Settings } from '#config/types.d.ts' */
/**
 * @import {
 *   BuildOptions,
 *   Detector,
 *   DetectResult,
 *   Invocation,
 *   ProviderAdapter,
 * } from '#providers/types.d.ts'
 */
/** @import { ModuleContext } from '#src/types.d.ts' */
/**
 * @import {
 *   InstructionsRefresh,
 *   OrchestratorIdentity,
 *   Prepared,
 *   SessionMode,
 * } from './types.d.ts'
 */

/**
 * The status line a tmux session's TUI runs (Claude Code reads it): it saves
 * the usage windows the CLI passes it to the session's files, where the
 * daemon reads them. Headless turns report them in their stream. With
 * `orchestrator.statusLine` off the session keeps the owner's own status
 * line, and its windows come only from jobs and headless turns.
 *
 * @param {SessionMode} mode - How the orchestrator runs
 * @param {{ home: string, filesDir: string, enabled: boolean }} options - The session's
 * own files, and `orchestrator.statusLine`
 * @returns {{ argv: string[], file: string } | null} The command and its file
 */
const statusLineFor = (mode, { home, filesDir, enabled }) => {
  if (mode !== 'tmux' || !enabled) {
    return null;
  }

  const file = join(filesDir, STATUS_LINE_FILE);

  return {
    argv: [...hookPaths(home), 'status-line', '--out', file],
    file,
  };
};

/**
 * Checks that the provider is installed and can be the orchestrator in this
 * mode.
 *
 * @param {object} options - The provider and the settings
 * @param {ProviderAdapter} options.adapter - The provider's adapter
 * @param {Settings} options.all - All settings
 * @param {SessionMode} options.mode - How the orchestrator runs
 * @param {Detector} options.detector - Finds what is installed
 * @param {boolean} options.redetect - Whether to look again instead of
 * trusting a cached result
 * @returns {Promise<DetectResult>} What is installed
 */
const detectProvider = async ({ adapter, all, mode, detector, redetect }) => {
  const detected = await detector.detect(adapter.id, all.providers, {
    force: redetect || (adapter.id === 'claude' && all.security.gate.enabled),
  });
  if (!detected.installed) {
    if (detected.errorCode === 'ENOENT') {
      throw invalid(missingCliMessage(adapter.label));
    }
    const what = detected.errorCode ? 'cannot be run' : 'is not installed';

    throw invalid(
      `${adapter.label} ${what}${detected.detail ? `: ${detected.detail}` : ''}`
    );
  }

  const problem = adapterRoleProblem(
    adapter,
    {
      role: 'orchestrator',
      model: orchestratorLaunch(all.orchestrator, all.providers).model,
      mode,
      providers: all.providers,
    },
    detected
  );
  if (problem) {
    throw invalid(problem);
  }

  const down = await adapter.serverProblem?.(
    all.providers[/** @type {keyof Settings['providers']} */ (adapter.id)]
  );
  if (down) {
    throw unavailable(down);
  }

  return detected;
};

/**
 * The environment of an invocation: a minimal base, the provider's settings and
 * the invocation's own, then Vespiary's, which nothing may override.
 *
 * @param {object} options - Where each part comes from
 * @param {NodeJS.ProcessEnv} options.env - The daemon's environment, of which
 * sessions get a minimal part
 * @param {Record<string, string> | undefined} options.providerEnv - The
 * provider's configured environment
 * @param {Invocation} options.invocation - The invocation
 * @param {Record<string, string>} options.vespiary - Vespiary's own variables
 * @returns {Record<string, string>} The environment
 */
const sessionEnv = ({ env, providerEnv, invocation, vespiary }) => ({
  ...minimalEnv(env),
  TERM: 'xterm-256color',
  ...providerEnv,
  ...invocation.env,
  ...vespiary,
});

/**
 * What a session or a turn needs before it starts: the provider and what is
 * installed of it, the account, the orchestrator's token, its instructions, and
 * the adapter's build options and environment.
 */
export class SessionSetup {
  /** @type {ModuleContext} */
  #ctx;

  /** @type {string | null} */
  #token = null;

  /** The next `prepare` detects the provider afresh. */
  #redetect = false;

  /**
   * The enabled orchestrators the instructions last named, joined.
   *
   * @type {string | null}
   */
  #team = null;

  /**
   * Creates the setup of one controller.
   *
   * @param {object} deps - What the setup works with
   * @param {ModuleContext} deps.ctx - The module context
   * @param {(id: string) => ProviderAdapter} deps.getProvider - Looks up a
   * provider adapter
   * @param {string} deps.apiUrl - The base URL agents use for REST and MCP
   * @param {NodeJS.ProcessEnv} deps.env - The daemon's environment, of which
   * sessions get a minimal part
   * @param {OrchestratorIdentity} deps.identity - Which orchestrator this is
   * @param {() => Promise<Settings['orchestrator']>} deps.settingsOf - Reads
   * its settings
   */
  constructor({ ctx, getProvider, apiUrl, env, identity, settingsOf }) {
    this.#ctx = ctx;
    this.services = ctx.services;
    this.paths = ctx.paths;
    this.getProvider = getProvider;
    this.apiUrl = apiUrl;
    this.env = env;
    this.identity = identity;
    this.settingsOf = settingsOf;
    this.detector = detectorOf(ctx) ?? createDetector({ env, getProvider });
    this.gateConfigFile = join(ctx.paths.home, GATE_CONFIG_FILE);
    this.filesDir = join(identity.dir, '.vespiary');
  }

  /**
   * All settings, the `orchestrator` section as this orchestrator sees it.
   *
   * @returns {Promise<Settings>} The settings
   */
  async #allSettings() {
    const all = await this.services.settings.getAll();
    const orchestrator = await this.settingsOf();

    return { ...all, orchestrator };
  }

  /**
   * The orchestrator's API token: issued once per controller, revoking any
   * earlier one. Each orchestrator has its own scope and label, so audit rows,
   * requests and jobs show which one acted.
   *
   * @returns {Promise<string>} The token
   */
  async #orchestratorToken() {
    if (this.#token) {
      return this.#token;
    }

    const { scope } = this.identity;
    await this.services.tokens.revokeScope(scope);
    const created = await this.services.tokens.create({
      label: scope,
      role: 'orchestrator',
      scope,
    });
    await this.services.memories.grant(created.id);
    this.#token = created.token;

    return created.token;
  }

  /**
   * Writes the instructions file the selected provider reads.
   *
   * @returns {Promise<InstructionsRefresh>} Who it names, and whether that
   * changed since the previous write
   */
  async refreshInstructions() {
    const all = await this.#allSettings();
    const adapter = this.getProvider(all.orchestrator.provider);
    const projects = await this.services.projects.list();
    const section = await this.services.settings.get('orchestrator');
    const peers = orchestratorSpecs(section)
      .filter(spec => spec.enabled)
      .map(spec => spec.id);
    const text = await buildInstructions({
      settings: all,
      projects,
      self: { id: this.identity.id, peers },
    });
    await mkdir(this.identity.dir, { recursive: true, mode: 0o700 });
    await writeInstructions({
      dir: this.identity.dir,
      fileName: adapter.instructionsFile,
      text,
    });
    const team = peers.toSorted().join(',');
    const teamChanged = this.#team !== null && this.#team !== team;
    this.#team = team;

    return {
      self: this.identity.id,
      peers,
      fileName: adapter.instructionsFile,
      teamChanged,
    };
  }

  /**
   * The account a session runs with: the pinned one, else the one it was made
   * with, else any usable one.
   *
   * @param {ProviderAdapter} adapter - The provider's adapter
   * @param {{ accountFailover?:boolean, pinned: string | null, prefer: string | null }} choice - The
   * pinned and the preferred account
   * @returns {Promise<Prepared['account']>} Its credential, or null when the
   * provider runs without one
   */
  async #account(adapter, choice) {
    const picked = await this.services.accounts.pick(adapter.id, {
      ...choice,
      availableOnly: true,
    });
    if (!picked) {
      return null;
    }

    const credential = await accountCredential(
      this.services.accounts,
      this.paths.home,
      picked
    );

    return { ...credential, fingerprint: picked.secret.fingerprint ?? null };
  }

  /**
   * Makes the next session or turn detect its provider again instead of
   * reusing a cached result, so a fix (an installed or now executable CLI)
   * takes effect on a manual start or restart.
   *
   * @returns {void}
   */
  redetectNext() {
    this.#redetect = true;
  }

  /**
   * @param {SessionMode} mode - Session kind
   * @param {boolean} enabled - Gate enabled
   * @param {boolean} statusLine - Status line enabled
   * @returns {Pick<BuildOptions,'gateCommand'|'statusLine'>} Session hooks
   */
  #hooks(mode, enabled, statusLine) {
    return {
      gateCommand: enabled
        ? gateHookArgv({
            scope: 'orchestrator',
            configFile: this.gateConfigFile,
          })
        : null,
      statusLine: statusLineFor(mode, {
        home: this.paths.home,
        filesDir: this.filesDir,
        enabled: statusLine,
      }),
    };
  }

  /**
   * @param {Settings['orchestrator']} settings - Current preferences
   * @param {Commands|undefined} saved - Last launch
   * @returns {Promise<boolean>} Whether adoption requires a fresh session
   */
  async staleHooks(settings, saved) {
    if (settings.provider !== 'claude') {
      return false;
    }
    const security = await this.services.settings.get('security');
    const expected = commandsOf(
      this.#hooks('tmux', security.gate.enabled, settings.statusLine)
    );
    const messaging = await this.services.settings.get('messaging');
    const problem = await hookProblem(
      join(this.filesDir, 'orchestrator-claude-settings.json'),
      {
        home: this.paths.home,
        scope: 'orchestrator',
        expected,
        approvalTimeoutSec: messaging.approvals.timeoutSec,
      }
    );
    return (
      Boolean(problem) ||
      saved?.gate !== expected.gate ||
      saved?.statusLine !== expected.statusLine
    );
  }

  /**
   * @param {Settings} all - Effective configuration
   * @param {SessionMode} mode - Session kind
   * @param {{account:BuildOptions['account'],detected:DetectResult}} selected - Login and CLI
   * @param {string} bearer - MCP credential
   * @returns {BuildOptions} Invocation options
   */
  #build(all, mode, { account, detected }, bearer) {
    const settings = orchestratorLaunch(all.orchestrator, all.providers);
    return {
      cwd: this.identity.dir,
      settings: all.providers[settings.provider],
      allProviders: all.providers,
      model: settings.model,
      effort: settings.effort,
      mcp: { url: `${this.apiUrl}/mcp`, token: bearer },
      ...this.#hooks(mode, all.security.gate.enabled, settings.statusLine),
      approvalTimeoutSec: all.messaging.approvals.timeoutSec,
      filesDir: this.filesDir,
      account,
      detected,
    };
  }

  /**
   * Try the launch builder without writing files or issuing a token.
   * @param {Settings} all - Candidate configuration
   * @param {Account | undefined} selected - Candidate login
   * @returns {Promise<boolean>}
   * Whether the current settings can produce an invocation.
   */
  async canLaunch(all, selected) {
    const { provider, mode } = all.orchestrator;
    const adapter = this.getProvider(provider);
    try {
      const detected = await detectProvider({
        adapter,
        all,
        mode,
        detector: this.detector,
        redetect: this.#redetect,
      });
      let account = null;
      if (selected) {
        account = await accountCredential(
          this.services.accounts,
          this.paths.home,
          selected
        );
      }
      const options = {
        ...this.#build(all, mode, { account, detected }, 'preflight'),
        initialPrompt: '',
      };
      if (mode === 'tmux') {
        adapter.buildInteractive(options);
      } else if (adapter.buildHeadlessTurn) {
        adapter.buildHeadlessTurn(options);
      } else {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Prepares a session or a turn.
   *
   * @param {SessionMode} mode - How the orchestrator runs
   * @param {{ preferAccount?: string | null }} [options] - The account the
   * session to resume was made with
   * @returns {Promise<Prepared>} The provider, account, build options and
   * environment
   */
  async prepare(mode, options = {}) {
    await stripHomeWrites(this.#ctx);
    const all = await this.#allSettings();
    const settings = all.orchestrator;
    const adapter = this.getProvider(settings.provider);
    const redetect = this.#redetect;
    this.#redetect = false;
    const detected = await detectProvider({
      adapter,
      all,
      mode,
      detector: this.detector,
      redetect,
    });
    const account = await this.#account(adapter, {
      pinned: settings.account,
      accountFailover: settings.accountFailover,
      prefer: options.preferAccount ?? null,
    });
    /** @type {Prepared['logins']} */
    let logins = {};
    if (account) {
      logins = await homeLogins(account.home, adapter);
    }
    const bearer = await this.#orchestratorToken();
    await this.refreshInstructions();
    await mkdir(this.filesDir, { recursive: true, mode: 0o700 });
    const providerSettings =
      all.providers[/** @type {keyof Settings['providers']} */ (adapter.id)];
    // The last session's windows may be another account's: the poll would
    // read them before the new TUI draws its first status line.
    await rm(join(this.filesDir, STATUS_LINE_FILE), { force: true });

    const build = this.#build(all, mode, { account, detected }, bearer);
    if (adapter.id === 'claude' && (build.gateCommand || build.statusLine)) {
      hookEntry(this.paths.home);
    }
    const vespiary = {
      VESPIARY_URL: this.apiUrl,
      VESPIARY_TOKEN: bearer,
      VESPIARY_HOME: this.paths.home,
      VESPIARY_GATE_CONFIG: this.gateConfigFile,
    };
    /**
     * The environment of one invocation of this session.
     *
     * @param {Invocation} invocation - The invocation
     * @returns {Record<string, string>} The environment
     */
    const envFor = invocation =>
      sessionEnv({
        env: this.env,
        providerEnv: providerSettings.env,
        invocation,
        vespiary,
      });

    return { all, settings, adapter, account, logins, build, envFor };
  }
}

/**
 * Why nothing may be sent through a provider now: its CLI hands it to a model
 * server on this machine that is down or not one Vespiary uses.
 *
 * @param {OrchestratorRuntime} runtime - Active session
 * @param {string} provider - The provider
 * @returns {Promise<string | null>} The reason, or null when it may
 */
export const serverProblem = async ({ services, getProvider }, provider) => {
  const providers = await services.settings.get('providers');
  const problem = await getProvider(provider).serverProblem?.(
    providers[/** @type {keyof Settings['providers']} */ (provider)]
  );

  return problem ?? null;
};

/** Starts the error of an orchestrator whose local model cannot be used. */
const MODEL_SERVER = 'Model server: ';

/** Leave a persistent terminal untouched until its provider can run.
 * @param {OrchestratorRuntime} runtime - Active session
 * @param {Settings['orchestrator']} settings - Selected orchestrator
 * @returns {Promise<boolean>} Whether a usable provider route is available now.
 */
export async function providerReady(runtime, settings) {
  const { services, session } = runtime;
  const { provider } = settings;
  const providers = await services.settings.get('providers');
  const config = providers[/** @type {keyof typeof providers} */ (provider)];
  if (config?.enabled === false) {
    await runtime.setState('needs_setup', {
      reason: 'Provider disabled',
    });
    return false;
  }
  if (runtime.lastError?.startsWith(MODEL_SERVER)) {
    runtime.lastError = null;
  }
  const down = await serverProblem(runtime, provider);
  if (down) {
    runtime.lastError = MODEL_SERVER + down;
    await runtime.setState('needs_setup', { reason: down });
    return false;
  }
  /** @type {Awaited<ReturnType<typeof resolveLogin>>} */
  let selected = {};
  if (!runsOnLogin(session, provider)) {
    selected = await resolveLogin(runtime, settings);
  }
  if (selected.reason) {
    runtime.lastError =
      selected.until === undefined
        ? selected.reason
        : `${selected.reason} until ${describeReset(selected.until)}`;
    await runtime.setState(
      selected.reason.endsWith('signed out') ? 'needs_setup' : 'failed',
      { reason: selected.reason }
    );
    return false;
  }
  const ready = await services.accounts.ready(
    provider,
    selected.account?.id ?? null
  );
  if (!ready) {
    await runtime.setState('needs_setup', {
      reason: 'Waiting for terms review',
    });
  }
  return ready;
}
