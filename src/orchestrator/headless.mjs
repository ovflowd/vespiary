import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';

import { cliMissing, missingCliMessage } from '#core/cli-missing.mjs';
import { KeyMask } from '#core/key-mask.mjs';
import { processExists, signalGroup } from '#core/proc.mjs';
import { groupAlive } from '#core/process-tree.mjs';
import { inputFailureCode, npmEnv } from '#core/process.mjs';
import { scrubText } from '#core/scrub.mjs';
import { withoutGroupWrite } from '#core/umask.mjs';
import { REAP_POLL_MS } from '#executor/constants.mjs';
import { environmentKeys, loginKeys } from '#providers/job-keys.mjs';
import { refusedSignIn } from '#providers/sign-in-refusal.mjs';
import {
  newestWindows,
  observed,
  readWrittenWindows,
} from '#providers/usage-windows.mjs';
import { createUsageAccumulator, usageSince } from '#providers/usage.mjs';
import { maskPane } from '#web/lib/pane-lines.mjs';

import {
  KILL_GRACE_MS,
  OUTPUT_GRACE_MS,
  OUTPUT_TAIL_LINES,
  STDERR_TAIL_CHARS,
} from './constants.mjs';

/** @import { Said } from '#providers/sign-in-refusal.mjs' */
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
/**
 * @import {
 *   OrchestratorStatus,
 *   SavedSession,
 *   Spawner,
 *   TurnResult,
 * } from './types.d.ts'
 */
/** @import { HeadlessConsole } from './headless-console.mjs' */
/** @import { HeadlessDriver } from './headless-driver.mjs' */

/**
 * @typedef {object} TurnState
 * @property {ReturnType<typeof createUsageAccumulator>} usage - The usage
 * reported so far
 * @property {string[]} text - The assistant's text and tool calls, one entry
 * each
 * @property {boolean} inChunks - The last entry of `text` is a message still
 * arriving in chunks
 * @property {string | null} sessionId - The session the provider reported
 * @property {string | null} error - Why the turn failed, once known
 * @property {boolean} completed - Saw the provider's final success event
 * @property {string | null} providerError - An error from the output stream
 * @property {Said} said - The same,
 * by what kind of event said it
 * @property {string} [inputCode] - Why the prompt could not be written
 * @property {NodeJS.Signals | null} signal - Signal that ended the child
 * @property {string} stderr - The end of the provider's stderr, longer than
 * what is used of it until its keys are masked
 * @property {ObservedWindow[]} windows - The usage windows reported so far
 * @property {boolean} leftover - It gave up waiting for a command the CLI
 * started
 */

/**
 * Adds an entry to the turn's text. A chunk continues the last entry when
 * that is made of chunks too, because entries are joined with a newline.
 *
 * @param {TurnState} turn - The turn, updated in place
 * @param {string} text - The text
 * @param {boolean} [chunk] - It is a piece of a longer message
 * @returns {void}
 */
const addText = (turn, text, chunk = false) => {
  const start = chunk && turn.inChunks ? turn.text.pop() : '';
  turn.text.push(`${start}${text}`);
  turn.inChunks = chunk;
};

/**
 * The end of the turn's text.
 *
 * @param {TurnState} turn - The turn
 * @returns {string} Its last entries, one per line
 */
const textOf = turn => turn.text.slice(-OUTPUT_TAIL_LINES).join('\n');

/**
 * The text of a turn that still runs, without the last word of a message that
 * arrives in chunks: masking does not recognise half a secret.
 *
 * @param {TurnState} turn - The turn
 * @returns {string} The end of its text so far
 */
const textSoFar = turn => {
  const text = textOf(turn);

  return turn.inChunks ? (/^.*\s/su.exec(text)?.[0] ?? '') : text;
};

/**
 * Keeps what a failed event says, and whether the CLI itself or a result that
 * can quote others says it. Copilot gives the reason in an error event, then
 * ends with a failed result that has none.
 *
 * @param {TurnState} turn - The turn, updated in place
 * @param {ProviderEvent} event - The event
 */
const noteFailure = (turn, { type, message, text }) => {
  const own = type === 'error';
  const said = own ? message : text;
  turn.providerError =
    said?.trim() || turn.providerError || 'the turn ended in an error';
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
    // Usage comes once per response, so the next chunk is another message.
    turn.inChunks = false;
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
    addText(turn, event.text, event.chunk);
  }

  if (event.type === 'tool' && event.name) {
    addText(turn, `[tool ${event.name}]`);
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
 * Whether the CLI exited, which frees its pid for another process.
 *
 * @param {ChildProcess} child - The provider's process
 * @returns {boolean} False while it runs, or when it never started
 */
const hasExited = child => child.exitCode !== null || child.signalCode !== null;

/**
 * Whether the CLI's process group exists, zombies included. The system does
 * not reuse the pid of a CLI that exited while its group has members, so a
 * process with that pid means the group is gone and the pid is someone else's.
 *
 * @param {ChildProcess} child - The provider's process, a group leader
 * @returns {boolean} True while the group exists
 */
const groupExists = child => {
  const { pid } = child;
  if (!pid || (hasExited(child) && processExists(pid))) {
    return false;
  }

  return processExists(-pid);
};

/**
 * Whether a command of the CLI still runs in its process group.
 *
 * @param {ChildProcess} child - The provider's process, which exited
 * @returns {Promise<boolean>} True while one runs
 */
const commandsRun = async child => {
  if (!child.pid || !groupExists(child)) {
    return false;
  }

  return groupAlive(child.pid);
};

/**
 * Signals the CLI and every command in its process group.
 *
 * @param {ChildProcess} child - The provider's process, a group leader
 * @param {NodeJS.Signals} signal - The termination signal
 * @returns {void}
 */
const signalTurn = (child, signal) => {
  if (groupExists(child)) {
    signalGroup(child.pid, signal);
  }
};

/**
 * Stops the process group when the turn runs too long or is aborted: SIGTERM,
 * then SIGKILL after a grace period. A command that holds the output of a CLI
 * that exited or was killed cannot keep the turn open for long.
 *
 * @param {ChildProcess} child - The provider's process
 * @param {TurnState} turn - The turn, whose error says why it stopped
 * @param {{ timeoutMs: number, signal?: AbortSignal, onUncertain?: (pid?: number) => void }} limits - The turn's time
 * limit and abort signal
 * @returns {() => Promise<void>} Waits for the commands of a stopped turn, then
 * stops watching
 */
const enforceLimits = (child, turn, { timeoutMs, signal, onUncertain }) => {
  /** @type {NodeJS.Timeout | undefined} */
  let next;
  let stopped = false;
  let killed = false;
  const timeout = AbortSignal.timeout(timeoutMs);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  /** Closes the output, so the turn ends without the command that holds it. */
  const giveUp = () => {
    turn.leftover = true;
    child.stdout?.destroy();
    child.stderr?.destroy();
  };
  /** Bounds the wait once the CLI exited and no signal is due any more. */
  const drain = () => {
    if (hasExited(child) && (killed || !stopped)) {
      next = setTimeout(giveUp, OUTPUT_GRACE_MS).unref();
    }
  };
  child.once('exit', drain);
  /**
   * Records why the turn stopped and kills it.
   *
   * @returns {void}
   */
  const onStop = () => {
    clearTimeout(next);
    stopped = true;
    turn.error = timeout.aborted
      ? `turn timed out after ${Math.round(timeoutMs / 60_000)} min`
      : 'turn aborted';
    onUncertain?.(child.pid);
    signalTurn(child, 'SIGTERM');
    next = setTimeout(() => {
      signalTurn(child, 'SIGKILL');
      killed = true;
      drain();
    }, KILL_GRACE_MS).unref();
  };
  if (stop.aborted) {
    onStop();
  } else {
    stop.addEventListener('abort', onStop, { once: true });
  }

  return async () => {
    if (stopped) {
      // A command that does not hold the CLI's output can outlive its close.
      let running = await commandsRun(child);
      while (running && !turn.leftover) {
        await sleep(REAP_POLL_MS);
        running = await commandsRun(child);
      }
    }
    clearTimeout(next);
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
  // An error alone does not confirm that the child is gone.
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
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (child.pid !== undefined) {
    onSubmit?.();
  }
  return child;
};

/**
 * Hands the prompt to the CLI.
 *
 * @param {ChildProcess} child - The provider's process
 * @param {TurnState} turn - The turn, which keeps why it could not be written
 * @param {'prompt' | 'ignore'} stdin - What the CLI reads
 * @param {string} prompt - The turn's prompt
 * @returns {void}
 */
const sendPrompt = (child, turn, stdin, prompt) => {
  child.stdin?.on('error', error => {
    if (stdin === 'prompt') {
      turn.inputCode = inputFailureCode(error);
    }
  });
  child.stdin?.end(stdin === 'prompt' ? prompt : undefined);
};

/**
 * @returns {TurnState} A turn that has said nothing yet
 */
const newTurn = () => ({
  usage: createUsageAccumulator(),
  text: [],
  inChunks: false,
  sessionId: null,
  error: null,
  completed: false,
  providerError: null,
  said: {},
  signal: null,
  stderr: '',
  windows: [],
  leftover: false,
});

/**
 * Lets the console show a turn's text while it runs, without the keys known
 * at its start. A login renewed meanwhile is hidden once the turn ends.
 *
 * @param {HeadlessConsole | undefined} shownOn
 * - The console, if the turn has one
 * @param {TurnState} turn - The turn
 * @param {Record<string, string>} env - The provider's environment
 * @param {Promise<string[]>} login - The tokens of its login from the start
 * @returns {Promise<void>} Settles once those tokens are hidden too
 */
const showLive = async (shownOn, turn, env, login) => {
  const live = new KeyMask(environmentKeys(env));
  shownOn?.follow(() => live.mask(textSoFar(turn)));
  const keys = await login;
  live.add(keys);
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
 * @param {HeadlessConsole} [options.console]
 * - Shows the turn's text, while it runs and after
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
  console: shownOn,
}) => {
  const child = spawnTurn(spawner, { ...invocation, isolated }, cwd, onSubmit);
  const turn = newTurn();
  const login = loginKeys(invocation.env, adapter);
  const shown = showLive(shownOn, turn, invocation.env, login);
  const exit = exited(child, turn, invocation, { cwd, onUncertain });
  const limits = { timeoutMs, signal, onUncertain };
  const release = enforceLimits(child, turn, limits);
  collectOutput(child, turn, parseLine);
  sendPrompt(child, turn, invocation.stdin, prompt);
  const exitCode = await exit;
  await release();
  const written = await readWrittenWindows(adapter ?? null, invocation.env);

  if (cliMissing({ code: exitCode }, invocation.command, invocation.env, cwd)) {
    turn.error = missingCliMessage(invocation.command);
  }
  await shown;
  await hideKeys(turn, invocation.env, adapter, login);
  shownOn?.keep(textOf(turn));
  const error = turnError(turn, exitCode, turn.inputCode);
  return {
    exitCode,
    completed: turn.completed && error === null,
    sessionId: turn.sessionId,
    usage: turn.usage.result(),
    text: textOf(turn),
    error: error
      ? maskPane(scrubText(error, Infinity, invocation.env?.VESPIARY_TOKEN))
      : null,
    signedOut: signedOut(turn, adapter?.id ?? '', turn.inputCode),
    windows: newestWindows(turn.windows, written),
    leftover: turn.leftover,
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
 * What the orchestrator's status says about its headless turns.
 *
 * @param {HeadlessDriver} driver - The driver
 * @returns {Pick<OrchestratorStatus, 'turnStartedAt' | 'lastTurn'>} The running
 * turn and the last one, each only when there is one
 */
export const turnStatus = ({ lastTurn, termination: { startedAt } }) => ({
  ...(startedAt !== null && { turnStartedAt: startedAt }),
  ...(lastTurn && { lastTurn }),
});
