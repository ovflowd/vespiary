import { invalid } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';
import { writeInvocationFiles } from '#providers/invocation-files.mjs';
import { usageLimitOf } from '#providers/limits.mjs';
import { maskPane } from '#web/lib/pane-lines.mjs';

import { RESUME_REASONS, TURN_TIMEOUT_MS } from './constants.mjs';
import {
  HeadlessTermination,
  runHeadlessTurn,
  turnUsage,
} from './headless.mjs';
import { launchTarget } from './instances.mjs';
import { buildResumePrompt } from './resume.mjs';
import {
  acknowledgeDecisions,
  evaluateHeadless,
  flushEvents,
  deliverQueued,
  startWake,
} from './wake-events.mjs';

/** @import { Invocation, UsageEntry } from '#providers/types.d.ts' */
/** @import { OrchestratorRuntime } from './runtime.mjs' */
/** @import { SessionSetup } from './setup.mjs' */
/**
 * @import {
 *   GuardAction,
 *   GuardState,
 *   LastTurn,
 *   Prepared,
 *   SavedSession,
 *   Session,
 *   Spawner,
 *   TurnResult,
 * } from './types.d.ts'
 */

/**
 * Runs the orchestrator as headless turns: one provider run per wake, resuming
 * the session it saved, batching the events that arrive while a turn runs into
 * the next one.
 */
export class HeadlessDriver {
  #wakePending = false;

  /** @type {NodeJS.Timeout | undefined} */
  #wakeTimer;

  /** @type {Promise<TurnResult | null> | null} */
  #turn = null;

  termination = new HeadlessTermination();

  #turns = 0;

  /** @type {LastTurn | null} */
  lastTurn = null;

  /** @type {ReturnType<typeof usageLimitOf>} The limit its last turn hit. */
  #limited = null;

  /** A turn got through since the last guard pass. */
  #activity = false;

  /**
   * Creates the driver of one controller.
   *
   * @param {object} deps - What the driver works with
   * @param {OrchestratorRuntime} deps.runtime - The shared runtime
   * @param {SessionSetup} deps.setup - Prepares turns
   * @param {Spawner} [deps.spawn] - Starts the provider, for tests
   * @param {number} deps.wakeDebounceMs - How long events gather before they
   * wake the orchestrator
   */
  constructor({ runtime, setup, spawn, wakeDebounceMs }) {
    this.runtime = runtime;
    this.setup = setup;
    this.spawn = spawn;
    this.wakeDebounceMs = wakeDebounceMs;
  }

  /**
   * The key a provider's session is saved under.
   *
   * @param {string} providerId - The provider
   * @returns {string} The key
   */
  #sessionKey(providerId) {
    return `session:${this.runtime.nodeId}:${providerId}`;
  }

  /**
   * The resume prompt, rebuilt from the database.
   *
   * @param {{ reason: string, continued: boolean }} options - Why it
   * (re)starts, and whether the conversation continues
   * @returns {Promise<string>} The prompt
   */
  async #resumePrompt({ reason, continued }) {
    return buildResumePrompt({
      services: this.runtime.services,
      now: this.runtime.clock.now(),
      reason,
      nodeId: this.runtime.nodeId,
      continued,
    });
  }

  /**
   * The session a turn resumes, if any. Sessions live in the account's home, so
   * one saved under another account is dropped; a turn that cannot resume and
   * is not a resume prompt already gets one in front.
   *
   * @param {object} turn - The turn
   * @param {SavedSession | undefined} turn.saved - The provider's saved session
   * @param {string} turn.providerId - The provider
   * @param {string | null} turn.accountId - The account the turn runs with
   * @param {string} turn.prompt - The turn's prompt
   * @param {string} turn.reason - Why the turn runs
   * @returns {Promise<{ sessionId: string | undefined, text: string }>} The
   * session to resume and the prompt to send
   */
  async #resumeOrRestart({ saved, providerId, accountId, prompt, reason }) {
    const sessionId =
      saved && saved.accountId === accountId ? saved.id : undefined;
    if (saved && !sessionId) {
      await this.runtime.kvDelete(this.#sessionKey(providerId));
    }

    if (sessionId || RESUME_REASONS.has(reason)) {
      return { sessionId, text: prompt };
    }

    const preamble = await this.#resumePrompt({
      reason: 'its previous session could not be resumed',
      continued: false,
    });

    return { sessionId, text: `${preamble}\n\n${prompt}` };
  }

  /**
   * Records how a turn ended: idle on success; on failure, the error, and
   * either the session or the account blamed.
   *
   * @param {TurnResult} result - The turn's result
   * @param
   * {{ providerId: string, account: { id: string } | null, resumed: boolean }}
   * turnInfo - What the turn ran with
   * @returns {Promise<void>}
   */
  async #settle(result, { providerId, account, resumed }) {
    const { runtime } = this;
    if (!result.error) {
      runtime.lastError = null;
      this.#limited = null;
      this.#activity = true;
      await runtime.setState('idle');

      return;
    }

    runtime.lastError = result.error;
    runtime.log.warn(
      { error: result.error, exitCode: result.exitCode },
      'headless orchestrator turn failed'
    );

    this.#limited = usageLimitOf(result.error, runtime.clock.now());
    if (resumed && !result.sessionId) {
      // The CLI could not open the saved session, which says nothing about the
      // account: the next turn starts afresh.
      await runtime.kvDelete(this.#sessionKey(providerId));
    } else if (account) {
      await runtime.blameAccount(account.id, result.error, this.#limited);
    }

    await runtime.setState('failed', { error: result.error });
  }

  /**
   * Runs the provider for one turn and records that it ran.
   *
   * @param {Prepared} prepared - The prepared turn
   * @param {Invocation} invocation - The provider's invocation
   * @param {{ text: string, reason: string, onSuccess?: () => Promise<void> }} turn - The prompt sent and why
   * the turn runs
   * @returns {Promise<TurnResult|null>} Null if leadership changed
   */
  async #execute({ adapter, envFor }, invocation, { text, reason, onSuccess }) {
    const { runtime } = this;
    await runtime.setState('working', { reason });
    const leading = await runtime.stillLeader('starting the headless provider');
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
      adapter,
      cwd: runtime.dir,
      prompt: text,
      timeoutMs: TURN_TIMEOUT_MS,
      signal: this.termination.controller.signal,
      spawn: this.spawn,
      onUncertain: this.termination.mark,
    });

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
    result.error = result.error && maskPane(result.error);
    this.lastTurn = {
      at: runtime.clock.now(),
      exitCode: result.exitCode,
      error: result.error,
      text: maskPane(result.text),
    };

    return result;
  }

  /**
   * Saves the session the turn ran in and records what it spent and the usage
   * windows it reported.
   *
   * @param {Prepared} prepared - The prepared turn
   * @param {TurnResult} result - The turn's result
   * @param {{ sessionId: string | undefined, saved: SavedSession | undefined }}
   * resumed - The session it resumed
   * @returns {Promise<void>}
   */
  async #recordTurn(
    { adapter, account, settings },
    result,
    { sessionId, saved }
  ) {
    const accountId = account?.id ?? null;
    const usage = adapter.sessionUsage
      ? turnUsage(result, sessionId, saved)
      : { spent: result.usage, baseline: undefined };
    if (result.sessionId) {
      await this.runtime.kvSet(this.#sessionKey(adapter.id), {
        id: result.sessionId,
        accountId,
        ...(usage.baseline && { usage: usage.baseline }),
      });
    }

    await this.runtime.recordTurn(usage.spent, result.windows, {
      adapter,
      accountId,
      model: settings.model,
    });
  }

  /**
   * Runs one turn, unless the orchestrator is disabled or stopped, or this node
   * no longer leads.
   *
   * @param {string} prompt - The turn's prompt
   * @param {string} reason - Why it runs
   * @param {() => Promise<void>} [onSuccess] - Delivery receipt
   * @returns {Promise<TurnResult | null>} The result; null when no turn ran
   */
  async #runTurn(prompt, reason, onSuccess) {
    const { runtime } = this;
    const current = await runtime.activeSettings();
    if (!current.enabled || runtime.manualStop) {
      return null;
    }

    const leading = await runtime.stillLeader('running an orchestrator turn');
    if (!leading) {
      return null;
    }

    const saved = await runtime.kvGet(this.#sessionKey(current.provider));
    const prepared = await this.setup.prepare('headless', {
      preferAccount: saved?.accountId,
    });
    const { adapter, account, build } = prepared;
    if (!adapter.buildHeadlessTurn) {
      throw invalid(`${adapter.label} has no headless mode`);
    }

    const accountId = account?.id ?? null;
    const { sessionId, text } = await this.#resumeOrRestart({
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
    const turn = { text, reason, onSuccess };
    const result = await this.#execute(prepared, invocation, turn);
    if (!result) {
      return null;
    }
    await this.#recordTurn(prepared, result, { sessionId, saved });
    await this.#settle(result, {
      providerId: adapter.id,
      account,
      resumed: Boolean(sessionId),
    });

    return result;
  }

  /**
   * Runs one turn, recording a turn that could not run, then lets the wake
   * lines queued meanwhile start the next.
   *
   * @param {string} prompt - The turn's prompt
   * @param {string} reason - Why it runs
   * @param {string[]} refs - Decisions named in this prompt
   * @param {() => Promise<void>} [onSuccess] - Delivery receipt
   * @returns {Promise<TurnResult | null>} The result; null when no turn ran
   */
  async #runGuarded(prompt, reason, refs, onSuccess) {
    const { runtime } = this;
    try {
      const result = await this.#runTurn(prompt, reason, onSuccess);
      if (result?.completed && refs.length) {
        await acknowledgeDecisions(runtime, refs);
      }
      return result;
    } catch (error) {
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
   * @param {string[]} [refs] - Decisions named in this prompt
   * @param {() => Promise<void>} [onSuccess] - Delivery receipt
   * @returns {boolean} True when preparation started
   */
  startTurn(prompt, reason, refs = [], onSuccess) {
    if (this.#turn || this.runtime.session?.mode !== 'headless') {
      return false;
    }

    this.#turn = this.#runGuarded(prompt, reason, refs, onSuccess);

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
   * @param {import('#config/types.d.ts').Settings['orchestrator']} current - Launch settings
   * @param {string} reason - Why the session starts
   */
  async launch(current, reason) {
    const { runtime } = this;
    const security = await runtime.services.settings.get('security');
    runtime.session = {
      ...launchTarget(current),
      accountId: null,
      startedAt: runtime.clock.now(),
      reason,
      gated: security.gate.enabled,
    };
    runtime.launches += 1;
    await runtime.kvSet('node', runtime.nodeId);
    const previous = await runtime.kvGet(this.#sessionKey(current.provider));
    const prompt = await this.#resumePrompt({
      reason,
      continued: Boolean(previous),
    });
    this.startTurn(prompt, 'start');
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

      return;
    }

    if (action.type === 'restart') {
      await runtime.kvDelete(this.#sessionKey(session.provider));
      await runtime.logRestart(action.reason, 'guard');
      const prompt = await this.#resumePrompt({
        reason: `the guard started a fresh session (${action.reason})`,
        continued: false,
      });
      this.startTurn(prompt, 'restart');

      return;
    }

    startWake(this, action, planned);
  }

  /**
   * Let the guard nudge, heartbeat or restart between turns.
   *
   * @returns {Promise<void>}
   */
  async tick() {
    const { runtime } = this;
    if (this.#turn) {
      runtime.lastObservation = { ...runtime.lastObservation, busy: true };

      return;
    }

    if (runtime.session?.mode !== 'headless') {
      return;
    }

    this.#wakePending = false;
    const session = runtime.session;
    if (!this.#limited) {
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
      limited: this.#limited,
      activity: this.#activity,
    });
    this.#activity = false;
    for (const action of result.actions) {
      await this.#perform(action, session, result.state);
    }

    if (!this.#turn) {
      await runtime.setState(
        result.status === 'working' ? 'idle' : result.status
      );
    }
  }

  /** Whether another turn has taken the session since the last stop. */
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
    this.termination.halt(this.running);
  }

  /**
   * An idle session still owns its slot. A child whose termination is
   * pending cannot release it until close.
   * @returns {import('./types.d.ts').Presence} The headless session's liveness
   */
  probe() {
    const session = this.runtime.session?.mode === 'headless';
    if (this.#turn && (!session || this.termination.uncertain)) {
      return 'unknown';
    }
    return session ? 'present' : 'absent';
  }
}
