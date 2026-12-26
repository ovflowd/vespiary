import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

import { cliMissing, missingCliMessage } from '#core/cli-missing.mjs';
import { KeyMask } from '#core/key-mask.mjs';
import { inputFailureCode, npmEnv } from '#core/process.mjs';
import { scrubText } from '#core/scrub.mjs';
import { withoutGroupWrite } from '#core/umask.mjs';
import { environmentKeys, loginKeys } from '#providers/job-keys.mjs';
import { refusedSignIn } from '#providers/sign-in-refusal.mjs';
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
import { endAlerts } from './start-backoff.mjs';

/** @import { Said } from '#providers/sign-in-refusal.mjs' */
/** @import { OrchestratorRuntime } from './runtime.mjs' */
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
 * @property {boolean} completed - Saw the provider's final success event
 * @property {string | null} providerError - An error from the output stream
 * @property {Said} said - The same,
 * by what kind of event said it
 * @property {NodeJS.Signals | null} signal - Signal that ended the child
 * @property {string} stderr - The end of the provider's stderr, longer than
 * what is used of it until its keys are masked
 * @property {ObservedWindow[]} windows - The usage windows reported so far
 */

/**
 * Keeps what a failed event says, and whether the CLI itself or a result that
 * can quote others says it.
 *
 * @param {TurnState} turn - The turn, updated in place
 * @param {ProviderEvent} event - The event
 */
const noteFailure = (turn, { type, message, text }) => {
  const own = type === 'error';
  const said = own ? message : text;
  turn.providerError = said?.trim() || 'the turn ended in an error';
  Object.assign(
    turn.said,
    own ? { error: said } : { isError: true, resultText: said }
  );
};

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

  if (event.type === 'error' || event.isError) {
    noteFailure(turn, event);
  } else if (event.type === 'result' || event.turnCompleted) {
    turn.completed = true;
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
    turn.stderr = (turn.stderr + chunk).slice(-2 * STDERR_TAIL_CHARS);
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
 * A rejected signal must leave escalation and the close listener in place.
 * @param {ChildProcess} child - The running provider
 * @param {NodeJS.Signals} signal - The termination signal
 */
const signalChild = (child, signal) => {
  try {
    child.kill(signal);
  } catch (error) {
    child.emit('error', error);
  }
};

/**
 * Stops the child when the turn runs too long or is aborted: SIGTERM, then
 * SIGKILL after a grace period.
 *
 * @param {ChildProcess} child - The provider's process
 * @param {TurnState} turn - The turn, whose error says why it stopped
 * @param {{ timeoutMs: number, signal?: AbortSignal, onUncertain?: (pid?: number) => void }} limits - The turn's time
 * limit and abort signal
 * @returns {() => void} Stops watching
 */
const enforceLimits = (child, turn, { timeoutMs, signal, onUncertain }) => {
  /** @type {NodeJS.Timeout | undefined} */
  let escalation;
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
    onUncertain?.(child.pid);
    signalChild(child, 'SIGTERM');
    escalation = setTimeout(
      () => signalChild(child, 'SIGKILL'),
      KILL_GRACE_MS
    ).unref();
  };
  if (stop.aborted) {
    onStop();
  } else {
    stop.addEventListener('abort', onStop, { once: true });
  }

  return () => {
    clearTimeout(escalation);
    stop.removeEventListener('abort', onStop);
  };
};

/**
 * Waits for the child to exit, or to fail to start.
 *
 * @param {ChildProcess} child - The provider's process
 * @param {TurnState} turn - The turn, whose error says why it could not start
 * @param {{command:string, env:NodeJS.ProcessEnv}} invocation - Spawn target
 * @param {{cwd:string, onUncertain?: (pid?: number) => void}} options - Directory and error callback
 * @returns {Promise<number | null>} The exit code; null when it could not start
 * or was killed by a signal
 */
const exited = async (child, turn, { command, env }, { cwd, onUncertain }) => {
  // A failed kill can emit error while the child is still running.
  child.on('error', error => {
    onUncertain?.(child.pid);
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
  });

  return new Promise(resolve => {
    child.once('close', (code, signal) => {
      turn.signal = signal;
      resolve(child.pid ? code : null);
    });
  });
};

/**
 * Prefer lifecycle failures, then broken input, over provider output that
 * could include the prompt.
 *
 * @param {TurnState} turn - Collected output and lifecycle errors
 * @param {number | null} exitCode - Child exit status
 * @param {string | undefined} inputCode - Failure writing the prompt
 * @returns {string | null} Why the turn failed
 */
function turnError(turn, exitCode, inputCode) {
  if (turn.error) {
    return turn.error;
  }
  if (inputCode) {
    const suffix = turn.signal ? ` (${turn.signal})` : '';
    return `prompt delivery failed: ${inputCode}${suffix}`;
  }
  if (turn.providerError || exitCode === 0) {
    return turn.providerError;
  }
  return turn.stderr.trim().split('\n').at(-1) || `exit code ${exitCode}`;
}

/**
 * Takes the turn's keys out of what it printed, before anything stores it.
 *
 * @param {TurnState} turn - Collected output and errors, updated in place
 * @param {Record<string, string>} env - The provider's environment
 * @param {Partial<ProviderAdapter> | undefined} adapter - The provider
 * @param {Promise<string[]>} login - The tokens of its login from the start,
 * which it can have renewed
 */
const hideKeys = async (turn, env, adapter, login) => {
  const before = await login;
  const after = await loginKeys(env, adapter);
  const mask = new KeyMask([...environmentKeys(env), ...before, ...after]);
  turn.text = mask.maskAcross(turn.text);
  // The start of it can be the rest of a key, so only its second half counts.
  const at = Math.max(0, turn.stderr.length - STDERR_TAIL_CHARS);
  const halves = [turn.stderr.slice(0, at), turn.stderr.slice(at)];
  [, turn.stderr] = mask.maskAcross(halves);
  turn.error = turn.error && mask.mask(turn.error);
  turn.providerError = turn.providerError && mask.mask(turn.providerError);
  turn.sessionId = turn.sessionId && mask.mask(turn.sessionId);
};

/**
 * How Vespiary itself ended a turn says nothing about the login.
 *
 * @param {TurnState} turn - Collected output and lifecycle errors
 * @param {string} provider - Agent CLI
 * @param {string | undefined} inputCode - Failure writing the prompt
 * @returns {boolean} Whether the provider refused it
 */
const signedOut = ({ error, said, stderr }, provider, inputCode) =>
  !error && !inputCode && refusedSignIn(provider, { ...said, stderr });

/**
 * Record dispatch only once the invocation has a child process.
 * @param {Spawner} spawner - Starts the provider
 * @param {{command: string, args: string[], env: Record<string, string>, isolated?: boolean}} invocation - Provider command
 * @param {string} cwd - Provider working directory
 * @param {() => void} [onSubmit] - Records provider dispatch
 * @returns {ChildProcess} The started child process used to track the turn.
 */
const spawnTurn = (spawner, invocation, cwd, onSubmit) => {
  const { command, args, isolated } = invocation;
  /** @type {[string, string[]]} */
  const line = isolated ? withoutGroupWrite(command, args) : [command, args];
  const child = spawner(...line, {
    cwd,
    env: npmEnv(invocation.env),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (child.pid !== undefined) {
    onSubmit?.();
  }
  return child;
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
 * @param
 * {Pick<ProviderAdapter, 'parseOutputLine' | 'readUsageWindows'> & Partial<ProviderAdapter>}
 * [options.adapter] - The provider: its stream parser, and where its CLI
 * writes usage windows and its login
 * @param {boolean} [options.isolated] - Whether jobs are in the daemon's group:
 * they may read what the turn makes, and not change it
 * @param {LineParser} [options.parseLine] - A stream parser in place of the
 * adapter's
 * @param {string} options.cwd - The orchestrator's working directory
 * @param {string} options.prompt - The turn's prompt
 * @param {number} options.timeoutMs - The longest the turn may run
 * @param {AbortSignal} [options.signal] - Aborts the turn
 * @param {(pid?: number) => void} [options.onUncertain] - Child termination is unconfirmed
 * @param {Spawner} [options.spawn] - Starts the process, for tests
 * @param {() => void} [options.onSubmit] - Records provider dispatch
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
  isolated,
  spawn: spawner = spawn,
  onUncertain,
  onSubmit,
}) => {
  const child = spawnTurn(spawner, { ...invocation, isolated }, cwd, onSubmit);
  /** @type {TurnState} */
  const turn = {
    usage: createUsageAccumulator(),
    text: [],
    sessionId: null,
    error: null,
    completed: false,
    providerError: null,
    said: {},
    signal: null,
    stderr: '',
    windows: [],
  };
  const login = loginKeys(invocation.env, adapter);
  const exit = exited(child, turn, invocation, { cwd, onUncertain });
  const limits = { timeoutMs, signal, onUncertain };
  const release = enforceLimits(child, turn, limits);
  collectOutput(child, turn, parseLine);
  /** @type {string | undefined} */
  let inputCode;
  child.stdin?.on('error', error => {
    if (invocation.stdin === 'prompt') {
      inputCode = inputFailureCode(error);
    }
  });
  child.stdin?.end(invocation.stdin === 'prompt' ? prompt : undefined);
  const exitCode = await exit;
  release();
  const written = await readWrittenWindows(adapter ?? null, invocation.env);

  if (cliMissing({ code: exitCode }, invocation.command, invocation.env, cwd)) {
    turn.error = missingCliMessage(invocation.command);
  }
  await hideKeys(turn, invocation.env, adapter, login);
  const error = turnError(turn, exitCode, inputCode);
  return {
    exitCode,
    completed: turn.completed && error === null,
    sessionId: turn.sessionId,
    usage: turn.usage.result(),
    text: turn.text.slice(-OUTPUT_TAIL_LINES).join('\n'),
    error: error
      ? scrubText(error, Infinity, invocation.env?.VESPIARY_TOKEN)
      : null,
    signedOut: signedOut(turn, adapter?.id ?? '', inputCode),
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
 * Ends the alert about a child that would not stop once it is gone.
 * @param {Promise<TurnResult | null>} turn - The turn it runs
 * @param {OrchestratorRuntime} runtime - Session owner
 * @param {string} kind - The alert's kind
 */
const endOnExit = async (turn, runtime, kind) => {
  try {
    await turn;
    await endAlerts(runtime, kind, 'The old session ended');
  } catch (err) {
    runtime.log.warn({ err }, 'could not end the alert');
  }
};

/** Tracks a single turn until close, even after its caller stops waiting. */
export class HeadlessTermination {
  controller = new AbortController();

  /** @type {number | undefined} */
  #pid;

  uncertain = false;

  /** @type {string | null} */
  error = null;

  /** @param {boolean} running - Whether a turn is preparing or running */
  halt(running) {
    if (running) {
      this.uncertain = true;
      this.controller.abort();
    }
  }

  /** @param {number} [pid] - Child whose exit is unconfirmed */
  mark = pid => {
    this.#pid = pid;
    this.uncertain = true;
  };

  /**
   * Bound the caller's wait without resolving the underlying turn.
   * @param {Promise<TurnResult | null> | null} turn - The running turn
   * @param {OrchestratorRuntime} runtime - Session owner
   * @returns {Promise<boolean>} Whether the turn ended before the deadline
   */
  async wait(turn, runtime) {
    if (!turn || this.error) {
      return !turn;
    }
    const since = new Date(runtime.clock.now()).toISOString().slice(11, 16);
    this.uncertain = true;
    this.error = `old session not confirmed dead since ${since} UTC`;
    const deadline = Promise.withResolvers();
    const timer = setTimeout(() => deadline.resolve(false), 30_000);
    try {
      const completed = (async () => {
        await turn;
        return true;
      })();
      const stopped = await Promise.race([completed, deadline.promise]);
      if (stopped) {
        return true;
      }
    } finally {
      clearTimeout(timer);
    }
    const target = this.#pid ? `pid ${this.#pid}` : 'headless process';
    this.error = `termination failed: ${target} still alive. ${this.error}. Confirm the process is gone, then run vespiary orchestrator restart.`;
    const kind = 'orchestrator.termination_failed';
    await runtime.alert(kind, 'warn', this.error);
    void endOnExit(turn, runtime, kind);
    return false;
  }
}
