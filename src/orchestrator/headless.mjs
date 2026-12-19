import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';

import { cliMissing, missingCliMessage } from '#core/cli-missing.mjs';
import { MINUTE_MS } from '#core/constants.mjs';
import { scrubText } from '#core/scrub.mjs';
import {
  AUTH_FAILURE,
  usageLimitOf,
  cooldownUntil,
} from '#providers/limits.mjs';
import {
  newestWindows,
  observed,
  readWrittenWindows,
} from '#providers/usage-windows.mjs';
import { createUsageAccumulator, usageSince } from '#providers/usage.mjs';

import {
  KILL_GRACE_MS,
  OUTPUT_TAIL_LINES,
  STDERR_TAIL_CHARS,
} from './constants.mjs';
import { saveRoute } from './pane-identity.mjs';

/** @import { ChildProcess } from 'node:child_process' */
/**
 * @import {
 *   LineParser,
 *   ObservedWindow,
 *   ProviderAdapter,
 *   ProviderEvent,
 *   UsageEntry,
 * } from '#providers/types.d.ts'
 */
/** @import { SavedSession, Spawner, TurnResult } from './types.d.ts' */

/**
 * @typedef {object} TurnState
 * @property {ReturnType<typeof createUsageAccumulator>} usage - The usage
 * reported so far
 * @property {string[]} text - The assistant's text and tool calls, one entry
 * each
 * @property {string | null} sessionId - The session the provider reported
 * @property {string | null} error - Why the turn failed, once known
 * @property {string} stderr - The end of the provider's stderr
 * @property {ObservedWindow[]} windows - The usage windows reported so far
 */

/**
 * Applies one event of the provider's stream to the turn.
 *
 * @param {TurnState} turn - The turn, updated in place
 * @param {ProviderEvent} event - The event
 * @returns {void}
 */
const applyEvent = (turn, event) => {
  if (event.usage) {
    turn.usage.add(event.usage);
  }

  if (event.sessionId) {
    turn.sessionId = event.sessionId;
  }

  if (event.windows) {
    turn.windows = newestWindows(
      turn.windows,
      observed(event.windows, Date.now())
    );
  }

  if (event.type === 'text' && event.text) {
    turn.text.push(event.text);
  }

  if (event.type === 'tool' && event.name) {
    turn.text.push(`[tool ${event.name}]`);
  }

  if (event.type === 'error' && event.message) {
    turn.error = event.message;
  }

  if (event.type === 'result' && event.isError) {
    turn.error = event.text ?? 'the turn ended in an error';
  }
};

/**
 * Follows the child's stdout and stderr into the turn.
 *
 * @param {ChildProcess} child - The provider's process
 * @param {TurnState} turn - The turn, updated in place
 * @param {LineParser} parseLine - The adapter's stream parser
 * @returns {void}
 */
const collectOutput = (child, turn, parseLine) => {
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', chunk => {
    turn.stderr = (turn.stderr + chunk).slice(-STDERR_TAIL_CHARS);
  });

  if (!child.stdout) {
    return;
  }

  createInterface({ input: child.stdout }).on('line', line => {
    const event = parseLine(line);
    if (event) {
      applyEvent(turn, event);
    }
  });
};

/**
 * Stops the child when the turn runs too long or is aborted: SIGTERM, then
 * SIGKILL after a grace period.
 *
 * @param {ChildProcess} child - The provider's process
 * @param {TurnState} turn - The turn, whose error says why it stopped
 * @param {{ timeoutMs: number, signal?: AbortSignal }} limits - The turn's time
 * limit and abort signal
 * @returns {() => void} Stops watching
 */
const enforceLimits = (child, turn, { timeoutMs, signal }) => {
  const timeout = AbortSignal.timeout(timeoutMs);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  /**
   * Records why the turn stopped and kills it.
   *
   * @returns {void}
   */
  const onStop = () => {
    turn.error = timeout.aborted
      ? `turn timed out after ${Math.round(timeoutMs / 60_000)} min`
      : 'turn aborted';
    child.kill('SIGTERM');
    setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS).unref();
  };
  stop.addEventListener('abort', onStop, { once: true });

  return () => stop.removeEventListener('abort', onStop);
};

/**
 * Waits for the child to exit, or to fail to start.
 *
 * @param {ChildProcess} child - The provider's process
 * @param {TurnState} turn - The turn, whose error says why it could not start
 * @param {{command:string, env:NodeJS.ProcessEnv}} invocation - Spawn target
 * @param {string} cwd - Working directory
 * @returns {Promise<number | null>} The exit code; null when it could not start
 * or was killed by a signal
 */
const exited = async (child, turn, { command, env }, cwd) => {
  try {
    const [code] = await once(child, 'close');

    return code;
  } catch (error) {
    turn.error = cliMissing(
      {
        code: null,
        errorCode: /** @type {NodeJS.ErrnoException} */ (error).code,
      },
      command,
      env,
      cwd
    )
      ? missingCliMessage(command)
      : `cannot start ${command}: ${/** @type {Error} */ (error).message}`;

    return null;
  }
};

/**
 * Runs one headless orchestrator turn: the provider's `buildHeadlessTurn`
 * command with the prompt on stdin, its JSON stream parsed with the adapter's
 * `parseOutputLine`.
 *
 * @param {object} options - The turn
 * @param
 * {{ command: string, args: string[], env: Record<string, string>, stdin: 'prompt' | 'ignore' }}
 * options.invocation - What to run
 * @param {Pick<ProviderAdapter, 'parseOutputLine' | 'readUsageWindows'>}
 * [options.adapter] - The provider: its stream parser, and where its CLI
 * writes usage windows
 * @param {LineParser} [options.parseLine] - A stream parser in place of the
 * adapter's
 * @param {string} options.cwd - The orchestrator's working directory
 * @param {string} options.prompt - The turn's prompt
 * @param {number} options.timeoutMs - The longest the turn may run
 * @param {AbortSignal} [options.signal] - Aborts the turn
 * @param {Spawner} [options.spawn] - Starts the process, for tests
 * @returns {Promise<TurnResult>} What the turn produced
 */
export const runHeadlessTurn = async ({
  invocation,
  adapter,
  parseLine = adapter?.parseOutputLine ?? (() => null),
  cwd,
  prompt,
  timeoutMs,
  signal,
  spawn: spawner = spawn,
}) => {
  const child = spawner(invocation.command, invocation.args, {
    cwd,
    env: invocation.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  /** @type {TurnState} */
  const turn = {
    usage: createUsageAccumulator(),
    text: [],
    sessionId: null,
    error: null,
    stderr: '',
    windows: [],
  };
  const release = enforceLimits(child, turn, { timeoutMs, signal });
  const exit = exited(child, turn, invocation, cwd);
  collectOutput(child, turn, parseLine);
  child.stdin?.on('error', () => {});
  child.stdin?.end(invocation.stdin === 'prompt' ? prompt : undefined);
  const exitCode = await exit;
  release();
  const written = await readWrittenWindows(adapter ?? null, invocation.env);

  if (cliMissing({ code: exitCode }, invocation.command, invocation.env, cwd)) {
    turn.error = missingCliMessage(invocation.command);
  }
  if (exitCode !== 0 && !turn.error) {
    turn.error =
      turn.stderr.trim().split('\n').at(-1) || `exit code ${exitCode}`;
  }

  return {
    exitCode,
    sessionId: turn.sessionId,
    usage: turn.usage.result(),
    text: turn.text.slice(-OUTPUT_TAIL_LINES).join('\n'),
    error: turn.error
      ? scrubText(turn.error, Infinity, invocation.env?.VESPIARY_TOKEN)
      : null,
    windows: newestWindows(turn.windows, written),
  };
};

/**
 * A turn's own spend for a provider whose reports carry the whole session's
 * totals: the difference from the totals saved with the session it resumed. A
 * turn that ended up in another session started from zero, and a turn that
 * reported nothing keeps the old baseline.
 *
 * @param {TurnResult} result - The turn's result
 * @param {string | undefined} resumedId - The session the turn resumed
 * @param {SavedSession | undefined} saved - The saved session, with its totals
 * @returns {{ spent: UsageEntry[], baseline: UsageEntry[] }} The turn's spend,
 * and the totals to save
 */
export const turnUsage = (result, resumedId, saved) => {
  const baseline =
    resumedId && result.sessionId === resumedId ? (saved?.usage ?? []) : [];

  return {
    spent: usageSince(baseline, result.usage),
    baseline: result.usage.length > 0 ? result.usage : baseline,
  };
};

/**
 * The prompt of a turn woken by events.
 *
 * @param {string[]} lines - What changed, one line each
 * @returns {string} The prompt
 */
export const wakePrompt = lines =>
  [
    'Vespiary woke you because something changed:',
    ...lines.map(line => `- ${line}`),
    'Handle it within your loop (requests, finished jobs, approvals, the queue and your board), then end the turn.',
  ].join('\n');
/**
 * Saves the session the turn ran in and records what it spent and the usage
 * windows it reported.
 *
 * @param {import('./runtime.mjs').OrchestratorRuntime} runtime - Active session
 * @param {import('./types.d.ts').Prepared} prepared - The prepared turn
 * @param {TurnResult} result - The turn's result
 * @param {{ sessionId: string | undefined, saved: SavedSession | undefined }}
 * resumed - The session it resumed
 * @returns {Promise<void>}
 */
export const recordHeadlessTurn = async (
  runtime,
  { adapter, account, settings },
  result,
  { sessionId, saved }
) => {
  const accountId = account?.id ?? null;
  const usage = adapter.sessionUsage
    ? turnUsage(result, sessionId, saved)
    : { spent: result.usage, baseline: undefined };
  if (result.sessionId) {
    runtime.conversation = result.sessionId;

    await runtime.kvSet(`session:${runtime.nodeId}:${adapter.id}`, {
      id: result.sessionId,
      accountId,
      ...(usage.baseline && { usage: usage.baseline }),
    });
    await saveRoute(runtime);
  }

  await runtime.recordTurn(usage.spent, result.windows, {
    adapter,
    accountId,
    model: settings.model,
  });
};

/**
 * A failed reset turn can report another limit or fail before reaching the
 * provider. Keep the original pause for reporting until a turn succeeds.
 * @param {import('./runtime.mjs').OrchestratorRuntime} runtime - Active session
 * @param {import('#providers/types.d.ts').UsageLimit|null} limit - Latest notice
 * @param {boolean} auth - The credential was rejected
 */
const recoveryFailure = async (runtime, limit, auth) => {
  const episode = runtime.guard.usageLimit;
  if (!episode) {
    return limit;
  }
  const now = runtime.clock.now();
  if (auth) {
    runtime.guard.usageLimit = null;
  } else if (limit) {
    runtime.guard.usageLimit = {
      ...limit,
      since: episode.since,
      retriedFor: null,
      busyTicks: 0,
      retryAfter: cooldownUntil(limit, now),
    };
  } else {
    const delay = Math.min(
      15 * MINUTE_MS,
      (episode.retryDelayMs ?? MINUTE_MS / 2) * 2
    );
    runtime.guard.usageLimit = {
      ...episode,
      retriedFor: null,
      retryAfter: now + delay,
      retryDelayMs: delay,
    };
  }
  await runtime.saveGuard();
  return runtime.guard.usageLimit;
};

/**
 * Only a successful turn or an authentication failure changes verification.
 * @param {import('./runtime.mjs').OrchestratorRuntime} runtime - Active session
 * @param {import('./types.d.ts').Prepared} prepared - Credential used
 * @param {TurnResult} result - Provider response
 * @param {string|undefined} resumed - Session the provider tried to resume
 */
export const settleHeadlessTurn = async (
  runtime,
  { adapter, account },
  result,
  resumed
) => {
  const provider = adapter.id;
  const accountId = account?.id ?? null;
  const { error } = result;
  const auth = error && AUTH_FAILURE.test(error);
  if (!error || auth) {
    await runtime.services.accounts.verifyRun(provider, accountId, !error);
  }
  runtime.lastError = error;
  if (!error) {
    await runtime.setState('idle');
    return null;
  }

  runtime.log.warn(
    { error, exitCode: result.exitCode },
    'headless orchestrator turn failed'
  );
  const limit = auth ? null : usageLimitOf(error, runtime.clock.now());
  if (resumed && !result.sessionId && !limit && !auth) {
    // An unopened conversation says nothing about the account.
    await runtime.kvDelete(`session:${runtime.nodeId}:${provider}`);
  } else if (accountId) {
    await runtime.blameAccount(accountId, error, limit);
  }
  const pause = await recoveryFailure(runtime, limit, Boolean(auth));
  await runtime.setState('failed', { error });
  return pause;
};

/**
 * @param {import('./runtime.mjs').OrchestratorRuntime} runtime - Active session
 * @param {string} provider - Provider name
 */
export const resumableSession = async (runtime, provider) => {
  const prior = await runtime.kvGet(`session:${runtime.nodeId}:${provider}`);
  return runtime.handoff ||
    (runtime.alternate && runtime.conversation !== prior?.id)
    ? null
    : prior;
};

/**
 * Consume the handoff only when preparing the turn, never while routing.
 * @param {import('./runtime.mjs').OrchestratorRuntime} runtime - Active session
 * @param {string} provider - Provider name
 */
export const resumeSession = async (runtime, provider) => {
  const saved = await resumableSession(runtime, provider);
  runtime.handoff = '';
  if (saved && !runtime.conversation) {
    runtime.conversation = saved.id;
    await saveRoute(runtime);
  }
  return saved;
};
