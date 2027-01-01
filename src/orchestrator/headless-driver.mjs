import { hasErrorCode, invalid } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';
import { writeInvocationFiles } from '#providers/invocation-files.mjs';
import { noteConversation } from '#services/issues/outside-session.mjs';

import { startPause } from './account.mjs';
import { TURN_TIMEOUT_MS } from './constants.mjs';
import { HeadlessConsole } from './headless-console.mjs';
import { HeadlessTermination } from './headless-termination.mjs';
import { runHeadlessTurn, turnUsage } from './headless.mjs';
import { launchTarget } from './instances.mjs';
import {
  completeTurn,
  headlessSessionKey,
  keepSaved,
  resumeHeadlessTurn,
  evaluateHeadless,
  failTurn,
  flushEvents,
  deliverQueued,
  startFresh,
  startResume,
  startWake,
} from './wake-events.mjs';

/** @import { Settings } from '#config/types.d.ts' */
/** @import { Presence } from './types.d.ts' */
/** @import { Invocation, UsageEntry, UsageLimit } from '#providers/types.d.ts' */
/** @import { OrchestratorRuntime } from './runtime.mjs' */
/** @import { SessionSetup } from './setup.mjs' */
/**
 * @import {
 *   GuardAction,
 *   GuardState,
 *   LastTurn,
 *   PendingWork,
 *   Prepared,
 *   SavedSession,
 *   Session,
 *   Spawner,
 *   TurnResult,
 * } from './types.d.ts'
 */

/** @typedef {{valid?:() => Promise<boolean>, refs?:string[], requests?:PendingWork['requests'], onSubmit?:() => void, onSuccess?:() => Promise<void>, onFailure?:() => void}} TurnReceipt */

/**
 * Runs the orchestrator as headless turns: one provider run per wake, resuming
 * the session it saved, batching the events that arrive while a turn runs into
 * the next one.
 */
export class HeadlessDriver {
  #wakePending = false;

  #guardFirst = false;

  /** @type {Map<string, number>} */
  queuedRetryAt = new Map();

  /** @type {NodeJS.Timeout | undefined} */
  #wakeTimer;

  /** @type {Promise<TurnResult | null> | null} */
  #turn = null;

  termination = new HeadlessTermination();

  #turns = 0;

  /** @type {LastTurn | null} */
  lastTurn = null;

  console = new HeadlessConsole();

  /** @type {UsageLimit | null} The limit its last turn hit. */
  limited = null;

  /** @type {string | null} The account renewed while its last turn was refused. */
  renewed = null;

  /** A turn got through since the last guard pass. */
  #activity = false;

  /** Turns in a row that failed. */
  #failures = 0;

  /**
   * Creates the driver of one controller.
   *
   * @param {object} deps - What the driver works with
   * @param {OrchestratorRuntime} deps.runtime - The shared runtime
   * @param {SessionSetup} deps.setup - Prepares turns
   * @param {(actions: GuardAction[]) => Promise<boolean>} deps.stands - Whether
   * the session goes on after the guard looked at it
   * @param {Spawner} [deps.spawn] - Starts the provider, for tests
   * @param {number} deps.wakeDebounceMs - How long events gather before they
   * wake the orchestrator
   */
  constructor({ runtime, setup, stands, spawn, wakeDebounceMs }) {
    this.runtime = runtime;
    this.setup = setup;
    this.stands = stands;
    this.spawn = spawn;
    this.wakeDebounceMs = wakeDebounceMs;
  }

  /**
   * Records how a turn ended: idle on success; on failure, the error, and
   * either the session or the account blamed.
   *
   * @param {Prepared} prepared - What the turn ran with
   * @param {TurnResult} result - The turn's result
   * @param {boolean} resumed - Whether it resumed a saved session
   * @returns {Promise<void>}
   */
  async #settle(prepared, result, resumed) {
    const { runtime } = this;
    if (result.error) {
      this.limited = await failTurn(this, prepared, result, resumed);
      // A limit or a login renewed meanwhile is no failure of the CLI.
      this.#failures += this.limited || this.renewed ? 0 : 1;

      return;
    }

    runtime.lastError = null;
    this.limited = null;
    this.renewed = null;
    this.#failures = 0;
    this.#activity = true;
    await runtime.setState('idle');
  }

  /**
   * Runs the provider for one turn and records that it ran.
   *
   * @param {Prepared} prepared - The prepared turn
   * @param {Invocation} invocation - The provider's invocation
   * @param {{ text: string, reason: string, valid?:() => Promise<boolean>, onSuccess?: () => Promise<void>, onSubmit?: () => void }} turn - The prompt sent and why
   * the turn runs
   * @returns {Promise<TurnResult|null>} Null if leadership changed
   */
  async #execute(
    { adapter, envFor },
    invocation,
    { text, reason, onSuccess, onSubmit, valid }
  ) {
    const { runtime } = this;
    await runtime.setState('working', { reason });
    const current = await valid?.();
    if (current === false) {
      await runtime.setState('idle');
      return null;
    }
    const leading = await runtime.maySend('starting the headless provider');
    if (
      !leading ||
      runtime.manualStop ||
      this.termination.uncertain ||
      runtime.session?.mode !== 'headless'
    ) {
      return null;
    }
    const result = await runHeadlessTurn({
      invocation: { ...invocation, env: envFor(invocation) },
      isolated: Boolean(runtime.ctx.config.executor?.agentUser),
      adapter,
      cwd: runtime.dir,
      prompt: text,
      timeoutMs: TURN_TIMEOUT_MS,
      signal: this.termination.controller.signal,
      spawn: this.spawn,
      onUncertain: this.termination.mark,
      onSubmit,
      console: this.console,
    });
    await this.termination.ended(result, runtime);

    if (!result.completed) {
      result.error ??= 'provider exited without confirming turn completion';
    } else if (onSuccess) {
      await onSuccess().catch(err =>
        runtime.log.error({ err }, 'headless receipt failed')
      );
    }
    runtime.guard = {
      ...runtime.guard,
      signature: `turn:${++this.#turns}`,
      lastActivityAt: runtime.clock.now(),
      nudgesInRow: 0,
      awaitingSince: null,
      waitingSince: {},
    };
    const { exitCode, error } = result;
    this.lastTurn = { at: runtime.clock.now(), exitCode, error };

    return result;
  }

  /**
   * Saves the session the turn ran in and records what it spent and the usage
   * windows it reported.
   *
   * @param {Prepared} prepared - The prepared turn
   * @param {TurnResult} result - The turn's result
   * @param {{sessionId?:string,saved?:any,since?:number}} turn - The session it
   * resumed, what was saved with it, and when its conversation began
   * @returns {Promise<void>}
   */
  async #recordTurn({ adapter, account, build }, result, turn) {
    const { sessionId, saved, since } = turn;
    const { runtime } = this;
    const accountId = account?.id ?? null;
    const usage = adapter.sessionUsage
      ? turnUsage(result, sessionId, saved)
      : { spent: result.usage, baseline: undefined };
    if (result.sessionId) {
      await runtime.kvSet(headlessSessionKey(runtime, adapter.id), {
        id: result.sessionId,
        accountId,
        since,
        ...(usage.baseline && { usage: usage.baseline }),
      });
    }

    await runtime.recordTurn(usage.spent, result.windows, {
      adapter,
      accountId,
      model: build.model ?? null,
      effort: /** @type {Session['effort']} */ (build.effort),
    });
  }

  /**
   * Runs one turn, unless the orchestrator is disabled or stopped, or this node
   * no longer leads.
   *
   * @param {string} prompt - The turn's prompt
   * @param {string} reason - Why it runs
   * @param {TurnReceipt} receipt - Submission and delivery callbacks
   * @returns {Promise<TurnResult | null>} The result; null when no turn ran
   */
  async #runTurn(prompt, reason, { onSuccess, onSubmit, valid }) {
    const { runtime } = this;
    const current = await runtime.activeSettings();
    if (!current.enabled || runtime.manualStop) {
      return null;
    }

    const leading = await runtime.maySend('running an orchestrator turn');
    if (!leading) {
      return null;
    }

    const saved = await runtime.kvGet(
      headlessSessionKey(runtime, current.provider)
    );
    const prepared = await this.setup.prepare('headless', {
      preferAccount: saved?.accountId,
    });
    const { adapter, account, build } = prepared;
    if (!adapter.buildHeadlessTurn) {
      throw invalid(`${adapter.label} has no headless mode`);
    }

    const accountId = account?.id ?? null;
    const { sessionId, text } = await resumeHeadlessTurn(runtime, {
      saved,
      providerId: adapter.id,
      accountId,
      prompt,
      reason,
    });
    const invocation = adapter.buildHeadlessTurn({
      ...build,
      sessionId,
      initialPrompt: text,
    });
    await writeInvocationFiles(invocation.files);
    if (runtime.session?.mode !== 'headless' || this.termination.uncertain) {
      return null;
    }
    runtime.session.accountId = accountId;
    runtime.session.gated = build.gateCommand !== null;
    const since = sessionId ? saved?.since : runtime.clock.now();
    this.console.began(since);
    await noteConversation(runtime.services.kv.set, runtime.id, since);
    const turn = { text, reason, onSuccess, onSubmit, valid };
    const result = await this.#execute(prepared, invocation, turn);
    if (!result) {
      return null;
    }
    await this.#recordTurn(prepared, result, { sessionId, saved, since });
    await this.#settle(prepared, result, Boolean(sessionId));

    return result;
  }

  /**
   * Runs one turn, recording a turn that could not run, then lets the wake
   * lines queued meanwhile start the next.
   *
   * @param {string} prompt - The turn's prompt
   * @param {string} reason - Why it runs
   * @param {TurnReceipt} receipt - What to settle after delivery
   * @returns {Promise<TurnResult | null>} The result; null when no turn ran
   */
  async #runGuarded(prompt, reason, receipt) {
    const { refs = [], requests = [], onFailure } = receipt;
    const { runtime } = this;
    let rejected = true;
    try {
      const result = await this.#runTurn(prompt, reason, receipt);
      rejected = result?.completed === false;
      if (result?.completed) {
        await completeTurn(runtime, { refs, requests }, result.text);
      }
      return result;
    } catch (error) {
      // An account that may not run now is no failure of the CLI.
      this.#failures += hasErrorCode(error, 'E_CONFLICT') ? 0 : 1;
      runtime.lastError = scrubText(
        error instanceof Error ? error.message : String(error)
      );
      runtime.log.error(
        { err: runtime.lastError },
        'headless orchestrator turn could not run'
      );

      try {
        await runtime.setState('failed', { error: runtime.lastError });
      } catch {
        // The failure is already logged; a failed event write changes nothing.
      }

      return null;
    } finally {
      if (rejected && onFailure) {
        this.#guardFirst = true;
        onFailure();
      }
      this.#turn = null;
      this.termination = new HeadlessTermination();

      if (this.#wakePending) {
        this.#scheduleWake();
      }
    }
  }

  /**
   * Starts a turn in the background unless one is running; queued wake lines
   * wait for the next.
   *
   * @param {string} prompt - The turn's prompt
   * @param {string} reason - Why it runs
   * @param {TurnReceipt} [receipt] - What to settle after delivery
   * @returns {boolean} True when preparation started
   */
  startTurn(prompt, reason, receipt = {}) {
    if (this.#turn || this.runtime.session?.mode !== 'headless') {
      return false;
    }

    this.termination.startedAt = this.runtime.clock.now();
    this.#turn = this.#runGuarded(prompt, reason, receipt);

    return true;
  }

  /**
   * Starts the debounce timer unless it runs.
   *
   * @returns {void}
   */
  #scheduleWake() {
    if (this.#wakeTimer || !this.runtime.active) {
      return;
    }

    this.#wakeTimer = setTimeout(() => {
      this.#wakeTimer = undefined;
      void flushEvents(this);
    }, this.wakeDebounceMs);
    this.#wakeTimer.unref?.();
  }

  /** Coalesce events while a turn is running. */
  wake() {
    if (this.runtime.session?.mode === 'headless') {
      this.#wakePending = true;
      if (!this.running) {
        this.#scheduleWake();
      }
    }
  }

  /**
   * Starts the first turn of a session.
   * @param {Settings['orchestrator']} current - Launch settings
   * @param {string} reason - Why the session starts
   */
  async launch(current, reason) {
    const { runtime } = this;
    const security = await runtime.services.settings.get('security');
    const key = headlessSessionKey(runtime, current.provider);
    const previous = await runtime.kvGet(key);
    // The guard retries only while a notice shows, and this turn may not run.
    this.limited = await startPause(runtime, current, previous?.accountId);
    this.#failures = 0;
    runtime.session = {
      ...launchTarget(current),
      accountId: null,
      startedAt: runtime.clock.now(),
      reason,
      gated: security.gate.enabled,
    };
    runtime.launches += 1;
    await runtime.kvSet('node', runtime.nodeId);
    const continued = await keepSaved(runtime, key, previous);
    await startResume(this, reason, 'start', continued);
  }

  /**
   * Carries out one guard action between turns.
   *
   * @param {GuardAction} action - The action
   * @param {Session} session - The session
   * @param {GuardState} planned - Guard state after delivery
   * @returns {Promise<void>}
   */
  async #perform(action, session, planned) {
    const { runtime } = this;
    if (action.type === 'alert') {
      await runtime.raise(action);
    } else if (action.type === 'restart') {
      await startFresh(this, session.provider, action.reason);
    } else {
      startWake(this, action, planned);
    }
  }

  /**
   * Let the guard nudge, heartbeat or restart between turns.
   *
   * @returns {Promise<void>}
   */
  async tick() {
    const { runtime } = this;
    if (this.#turn) {
      await this.termination.observe(runtime);

      return;
    }

    if (runtime.session?.mode !== 'headless') {
      return;
    }

    this.#wakePending = false;
    const session = runtime.session;
    const queueFirst = !this.#guardFirst && !this.limited;
    this.#guardFirst = false;
    if (queueFirst) {
      const queued = await deliverQueued(this);
      if (queued) {
        return;
      }
    }
    const result = await evaluateHeadless(runtime, {
      alive: true,
      ready: true,
      busy: false,
      dialog: false,
      signature: `turn:${this.#turns}`,
      limited: this.limited,
      activity: this.#activity,
    });
    this.#activity = false;
    const stands = await this.stands(result.actions);
    if (!stands) {
      return;
    }
    for (const action of result.actions) {
      await this.#perform(action, session, result.state);
    }

    if (!this.#turn && !queueFirst && !this.limited) {
      await deliverQueued(this);
    }
    if (!this.#turn) {
      await runtime.setState(
        result.status === 'working' ? 'idle' : result.status
      );
    }
  }

  /**
   * Whether a turn failed again after a first retry.
   *
   * @returns {boolean} Whether at least two consecutive headless turns failed.
   */
  get keepsFailing() {
    return this.#failures > 1;
  }

  /**
   * Whether another turn has taken the session since the last stop.
   *
   * @returns {boolean} Whether the driver currently owns an active turn.
   */
  get running() {
    return Boolean(this.#turn);
  }

  /**
   * Requests termination without releasing the turn until close.
   * @returns {Promise<boolean>} Whether the turn ended before the deadline
   */
  abort() {
    this.#wakePending = false;
    this.halt();
    return this.termination.wait(this.#turn, this.runtime);
  }

  /**
   * Daemon shutdown or leadership loss: no more wakes, and a running turn is
   * told to stop.
   *
   * @returns {void}
   */
  halt() {
    clearTimeout(this.#wakeTimer);
    this.#wakeTimer = undefined;
    this.#failures = 0;
    this.termination.halt(this.running);
  }

  /**
   * An idle session still owns its slot. A child whose termination is
   * pending cannot release it until close.
   * @returns {Presence} The headless session's liveness
   */
  probe() {
    const session = this.runtime.session?.mode === 'headless';
    if (this.#turn && (!session || this.termination.uncertain)) {
      return 'unknown';
    }
    return session ? 'present' : 'absent';
  }
}
