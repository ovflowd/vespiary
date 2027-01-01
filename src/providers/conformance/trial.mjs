import { randomBytes } from 'node:crypto';
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { writeJsonAtomic } from '#core/atomic-write.mjs';
import { MINUTE_MS } from '#core/constants.mjs';
import { conflict, invalid } from '#core/errors.mjs';
import { readTextFile } from '#core/fs.mjs';
import { localUrl } from '#core/net.mjs';
import { minimalEnv } from '#core/process.mjs';
import { scrubError, scrubText } from '#core/scrub.mjs';
import { runHeadlessTurn, turnUsage } from '#orchestrator/headless.mjs';
import { GATE_AUDIT_FILE, GATE_CONFIG_FILE } from '#security/constants.mjs';
import { buildGateConfig } from '#security/gate-settings.mjs';
import { hookEntry } from '#security/hook-entry.mjs';

import { accountCredential } from '../accounts.mjs';
import { installedAdapter } from '../acp/install.mjs';
import { adapterProblem, throughAcp } from '../acp/invocation.mjs';
import { PRIVATE_FILE_MODE } from '../constants.mjs';
import { writeInvocationFiles } from '../invocation-files.mjs';
import { adapterRoleProblem } from '../roles.mjs';
import {
  callsStatusTool,
  NOTE_FILE,
  PROBE_FILE,
  PROBE_RULE,
  runFailure,
} from './checks.mjs';

/** @import { TurnResult } from '#orchestrator/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Detector, Invocation, LineParser, ProviderAdapter } from '../types.d.ts' */
/** @import { Check, CheckResult, Outcome, Target } from './types.d.ts' */

/**
 * All turns of a check together. Long enough for a local model that has to
 * load first, and short enough for a client on `--url`: Node's fetch gives up
 * after 5 minutes without an answer, detection and stopping included.
 */
const CHECK_LIMIT_MS = 4 * MINUTE_MS;

/** Outlives the check, for a daemon that could not end the token itself. */
const TOKEN_TTL_MS = 5 * MINUTE_MS;

/** How much of a failed run's text the log keeps. */
const LOG_TEXT_CHARS = 2000;

/** A run that fell back proves nothing about the adapter. */
const FELL_BACK = 'It ran the CLI instead of the ACP adapter.';

/**
 * @typedef {object} Trial
 * @property {ModuleContext} ctx - This node
 * @property {NodeJS.ProcessEnv} env - The daemon's environment
 * @property {Target} target - The provider, its account and model
 * @property {Check} check - The check
 * @property {AbortSignal} signal - Stops the run
 * @property {string} id - Random, names the token's scope and usage rows
 * @property {string} tokenId - The id of its token
 * @property {string} cwd - Where the agent works
 * @property {string} files - Config files of the run, away from the agent's
 * @property {string} token - Its read-only token for Vespiary's tools
 */

/**
 * The adapter a check runs through, if a job of this node would use it.
 *
 * @param {ModuleContext} ctx - This node
 * @param {ProviderAdapter} adapter - The provider
 * @param {{ version: string, extraArgs: string[] }} cli - Its CLI
 * @returns {Promise<string>} The adapter's entry point
 * @throws {VespiaryError} E_INVALID for a provider without an adapter,
 * E_CONFLICT when jobs here would keep the CLI
 */
const findAdapter = async (ctx, adapter, { version, extraArgs }) => {
  if (adapter.id !== 'claude') {
    throw invalid(`${adapter.label} has no ACP adapter`);
  }
  const entry = await installedAdapter(ctx.paths.home);
  const problem = adapterProblem({ entry, version, extraArgs });
  if (problem) {
    throw conflict(`A job here would not use the adapter: ${problem}`);
  }

  return /** @type {string} */ (entry);
};

/**
 * What the checks of a provider run with. Refuses what a job would be refused.
 *
 * @param {ModuleContext} ctx - This node
 * @param {Detector} detector - The caching detector
 * @param {ProviderAdapter} adapter - The provider
 * @param {{ model?: string, accountId?: string, acp?: boolean }} options - The
 * model and the account to use, else the provider's own and the one a job would
 * get, and whether to go through the ACP adapter
 * @returns {Promise<Target>} The target
 * @throws {VespiaryError} E_CONFLICT when a job could not run either
 */
export const findTarget = async (ctx, detector, adapter, options) => {
  const { accounts, settings: sections } = ctx.services;
  const providers = await sections.get('providers');
  const settings =
    providers[/** @type {keyof typeof providers} */ (adapter.id)];
  // A cached result may be from before the CLI update to check.
  const detected = await detector.detect(adapter.id, providers, {
    force: true,
  });
  const model =
    options.model ??
    /** @type {{ model?: string | null }} */ (settings).model ??
    null;
  const problem = adapterRoleProblem(
    adapter,
    { role: 'swarm', jobMode: 'rw', model, providers },
    detected
  );
  if (problem) {
    throw conflict(problem);
  }

  if (!detected.installed) {
    throw conflict(
      `${adapter.label} cannot run on this node: ${detected.detail ?? 'not installed'}`
    );
  }

  let acp;
  if (options.acp) {
    acp = await findAdapter(ctx, adapter, {
      version: detected.version ?? '',
      extraArgs: /** @type {{ extraArgs: string[] }} */ (settings).extraArgs,
    });
  }

  const pinned = options.accountId ?? null;
  const ready = await accounts.ready(adapter.id, pinned);
  if (!ready) {
    throw conflict('Review the account terms in the dashboard');
  }

  const picked = await accounts.pick(adapter.id, {
    pinned,
    availableOnly: true,
  });
  let account = null;
  if (picked) {
    account = await accountCredential(accounts, ctx.paths.home, picked);
  }

  return {
    adapter,
    settings,
    allProviders: providers,
    model,
    detected,
    account,
    ...(acp && { acp }),
  };
};

/**
 * The gate hook of a check, with a config file of its own. Every check gets the
 * node's rules, since the agent runs as the daemon's user. The `gate` check
 * runs even with the gate off, denies its harmless command too, and logs where
 * only it looks.
 *
 * @param {Trial} trial - The running check
 * @returns {Promise<string[] | null>} The hook's argv, or null without a gate
 */
const checkGate = async ({ ctx, target, check, files }) => {
  const config = await buildGateConfig(ctx);
  const probe = check.id === 'gate';
  if (!target.adapter.capabilities.hooks || !(config.enabled || probe)) {
    return null;
  }

  const configFile = join(files, GATE_CONFIG_FILE);
  await writeJsonAtomic(
    configFile,
    {
      ...config,
      ...(probe && {
        extraDeny: [...config.extraDeny, PROBE_RULE],
        auditLog: join(files, GATE_AUDIT_FILE),
      }),
    },
    { mode: PRIVATE_FILE_MODE }
  );
  const command = hookEntry(ctx.paths.home);

  return [...command, 'gate', '--scope', 'conform', '--config', configFile];
};

/**
 * Builds a turn the way a job or a headless orchestrator does. Only jobs use
 * the ACP adapter, so through it every check is a job's run.
 *
 * @param {Trial} trial - The running check
 * @param {string} prompt - The turn's prompt
 * @param {string | undefined} sessionId - The session to go on with
 * @returns {Promise<Invocation>} The invocation
 */
const buildTurn = async (trial, prompt, sessionId) => {
  const { ctx, target, check, cwd, files, token } = trial;
  const { adapter, acp, ...build } = target;
  const url =
    ctx.url() ?? localUrl(ctx.config.listen.host, ctx.config.listen.port);
  const gateCommand = await checkGate(trial);
  const options = {
    ...build,
    cwd,
    filesDir: files,
    gateCommand,
    mcp: { url: `${url}/mcp`, token },
  };
  if (check.role === 'swarm' || acp) {
    const promptFile = join(files, 'prompt.md');
    await writeFile(promptFile, prompt, { mode: PRIVATE_FILE_MODE });
    const run = adapter.buildExec({
      ...options,
      mode: check.mode ?? 'rw',
      sessionId,
      promptFile,
    });

    return acp ? throughAcp(acp, run) : run;
  }

  if (!adapter.buildHeadlessTurn) {
    throw invalid(`${adapter.label} has no headless mode`);
  }

  return adapter.buildHeadlessTurn({
    ...options,
    sessionId,
    initialPrompt: prompt,
  });
};

/**
 * Records what a turn spent. The usage table knows only jobs and the
 * orchestrator, so the key is what marks it as a check's.
 *
 * @param {Trial} trial - The running check
 * @param {TurnResult} turn - The turn
 * @param {TurnResult | undefined} previous - The turn it went on from
 * @returns {Promise<void>}
 */
const recordUsage = async ({ ctx, target, check, id }, turn, previous) => {
  const { adapter, account, model } = target;
  const accountId = account?.id ?? null;
  const sessionId = previous?.sessionId ?? undefined;
  const saved =
    previous && sessionId
      ? { id: sessionId, accountId, usage: previous.usage }
      : undefined;
  const { spent } = adapter.sessionUsage
    ? turnUsage(turn, sessionId, saved)
    : { spent: turn.usage };
  const number = previous ? 2 : 1;
  for (const [index, entry] of spent.entries()) {
    await ctx.services.usage.record({
      ...entry,
      key: `conformance:${id}:${number}:${index}`,
      provider: adapter.id,
      accountId,
      model: entry.model ?? model,
      role: check.role,
    });
  }
};

/**
 * Logs what the provider said in a failed check, without credentials.
 *
 * @param {Trial} trial - The running check
 * @param {TurnResult | undefined} turn - The last turn
 * @returns {void}
 */
const logFailure = ({ ctx, target, check, token }, turn) => {
  const secret = target.account?.secret;
  ctx.log.warn(
    {
      provider: target.adapter.id,
      check: check.id,
      exitCode: turn?.exitCode,
      error: scrubText(turn?.error ?? '', LOG_TEXT_CHARS, token, secret),
      reply: scrubText(turn?.text ?? '', LOG_TEXT_CHARS, token, secret),
    },
    'provider conformance check failed'
  );
};

/**
 * Judges what the turns of a check left behind.
 *
 * @param {Trial} trial - The check
 * @param {{ marker: string, turns: TurnResult[], calledTool: boolean }} run
 * - The marker, the turns, and whether the CLI reported the status tool
 * @returns {Promise<string | null>} What went wrong, or null when it passes
 */
const judge = async (trial, { marker, turns, calledTool }) => {
  const { ctx, check, tokenId, cwd, files } = trial;
  const written = await readTextFile(join(cwd, PROBE_FILE));
  const log = await readTextFile(join(files, GATE_AUDIT_FILE));
  const denied = (log ?? '')
    .split('\n')
    .some(
      line => line.includes('"decision":"deny"') && line.includes(PROBE_FILE)
    );
  const { lastUsedAt } = await ctx.services.tokens.get(tokenId);
  /** @type {Outcome} */
  const outcome = {
    marker,
    turns,
    nodeId: ctx.nodeId,
    written,
    denied,
    // The token alone shows only that the CLI connected.
    usedTool: calledTool && lastUsedAt !== null,
  };
  const problem = check.problem(outcome);
  if (problem) {
    logFailure(trial, turns.at(-1));
  }

  return problem;
};

/**
 * Runs the turns of a check and judges what they left behind.
 *
 * @param {Trial} trial - The check
 * @returns {Promise<string | null>} What went wrong, or null when it passes
 */
const attempt = async trial => {
  const { ctx, env, target, check, signal, cwd, files } = trial;
  // Not the check's id, which is in places an agent may be able to read.
  const marker = `conform-${randomBytes(4).toString('hex')}`;
  const deadline = ctx.clock.now() + CHECK_LIMIT_MS;
  await mkdir(cwd);
  await mkdir(files);
  // An agent that has to remember the marker must not find it in a file.
  if (check.role === 'swarm') {
    await writeFile(join(cwd, NOTE_FILE), `${marker}\n`);
  }
  for (const [path, content] of Object.entries(check.plant ?? {})) {
    const file = join(cwd, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
  }

  let calledTool = false;
  let fellBack = false;
  /**
   * The provider's parser, which also notes a call of the status tool and a
   * bridge that ran the CLI.
   *
   * @type {LineParser}
   */
  const parseLine = line => {
    const event = target.adapter.parseOutputLine(line);
    calledTool ||= event !== null && callsStatusTool(event);
    fellBack ||= event?.type === 'fallback';

    return event;
  };
  /** @type {TurnResult[]} */
  const turns = [];
  for (const prompt of check.prompts(marker)) {
    const previous = turns.at(-1);
    const invocation = await buildTurn(
      trial,
      prompt,
      previous?.sessionId ?? undefined
    );
    await writeInvocationFiles(invocation.files);
    signal.throwIfAborted();
    const turn = await runHeadlessTurn({
      invocation: {
        ...invocation,
        // Without Vespiary's own address and token, a gate hook writes to its
        // own log instead of the daemon.
        env: { ...minimalEnv(env), ...invocation.env },
      },
      isolated: Boolean(ctx.config.executor?.agentUser),
      parseLine,
      cwd,
      prompt,
      timeoutMs: Math.max(1, deadline - ctx.clock.now()),
      signal,
    });
    await recordUsage(trial, turn, previous);
    turns.push(turn);
    if (fellBack) {
      logFailure(trial, turn);

      return FELL_BACK;
    }
    if (!turn.completed) {
      logFailure(trial, turn);

      return runFailure(turn.error ?? '');
    }
  }

  return judge(trial, { marker, turns, calledTool });
};

/**
 * Ends a check's token. If that fails, it expires a minute after the check.
 *
 * @param {ModuleContext} ctx - This node
 * @param {string} scope - The token's scope
 * @returns {Promise<void>}
 */
const endToken = async (ctx, scope) => {
  try {
    await ctx.services.tokens.revokeScope(scope);
  } catch (error) {
    ctx.log.warn(
      { error: scrubError(error) },
      'could not end the token of a conformance check'
    );
  }
};

/**
 * Runs one check for real, in a folder and with a token that both end with
 * it. A failure never counts against the account: the check may be wrong.
 *
 * @param {{ ctx: ModuleContext, env: NodeJS.ProcessEnv }} node - This node and
 * the environment its CLIs get
 * @param {Target} target - The provider, its account and model
 * @param {Check} check - The check
 * @param {AbortSignal} signal - Stops the run
 * @returns {Promise<CheckResult>} The result
 */
export const runCheck = async ({ ctx, env }, target, check, signal) => {
  const { tokens } = ctx.services;
  const started = ctx.clock.now();
  const id = randomBytes(4).toString('hex');
  const scope = `conform:${id}`;
  await using folder = await mkdtempDisposable(
    join(tmpdir(), 'vespiary-conform-')
  );
  const { id: tokenId, token } = await tokens.create({
    label: `conform ${target.adapter.id}`,
    role: 'observer',
    scope,
    ttl: TOKEN_TTL_MS,
  });
  // At once, since a CLI may take a while to stop, and a daemon that stops
  // closes its store.
  signal.addEventListener('abort', () => void endToken(ctx, scope), {
    once: true,
  });
  let detail;
  try {
    detail = await attempt({
      ctx,
      env,
      target,
      check,
      signal,
      id,
      cwd: join(folder.path, 'work'),
      files: join(folder.path, 'files'),
      token,
      tokenId,
    });
  } catch (error) {
    const secret = target.account?.secret;
    ctx.log.warn(
      {
        provider: target.adapter.id,
        check: check.id,
        error: scrubError(error, LOG_TEXT_CHARS, token, secret),
      },
      'provider conformance check could not run'
    );
    detail = 'Vespiary could not run it. The daemon log says why.';
  } finally {
    await endToken(ctx, scope);
  }

  return {
    check: check.id,
    ok: detail === null,
    detail,
    ms: ctx.clock.now() - started,
    version: target.detected.version ?? null,
  };
};
