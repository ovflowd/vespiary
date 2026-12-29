import { commandsOf } from '#security/deployed-hooks.mjs';

import { carryPause, observeAccount } from '../account.mjs';
import {
  ADOPTED,
  EXIT_LINES,
  NO_PANE_HINTS,
  QUICK_EXIT_MS,
} from '../constants.mjs';
import { detectDecision, finalPaneReply } from '../decisions.mjs';
import { manageDoctor } from '../doctor.mjs';
import { evaluateGuard, renewedGuardState } from '../guard.mjs';
import { launchTarget } from '../instances.mjs';
import { maskedCapture } from '../pane-capture.mjs';
import { inputReader, blocksTyping } from '../pane-input.mjs';
import { serverProblem } from '../setup.mjs';
import { endAlerts, StartBackoff } from '../start-backoff.mjs';
import { TranscriptUsage } from '../transcript-usage.mjs';
import { deliverQueuedToPane } from '../wake-events.mjs';
import { beforeDelivery, sendWake } from '../wake.mjs';
import { readForGuard, submitLine } from './input.mjs';
import {
  buildInteractiveInvocation,
  hookRefresh,
  isOpenSession,
  describeQuickExit as quickExit,
  lastStart,
  paneStart,
  saveStart,
  startTmuxSession,
} from './launch.mjs';
import { resetReceipts, settleUncertain } from './receipt.mjs';

/** @import { OrchestratorRuntime } from '../runtime.mjs' */
/** @import { SessionSetup } from '../setup.mjs' */
/**
 * @import {
 *   GuardAction,
 *   GuardResult,
 *   GuardState,
 *   PaneState,
 *   PaneView,
 *   PendingWork,
 *   Prepared,
 *   Session,
 *   Tmux,
 *   Wake,
 * } from '../types.d.ts'
 */

/**
 * Runs the orchestrator's interactive CLI in tmux: launches it, types into it,
 * watches its pane with the guard, relaunches it when it ends, and counts its
 * tokens from the CLI's transcripts.
 */
export class TmuxDriver {
  /** @type {((snapshot: string) => Promise<boolean>) | null} */
  pendingTurn = null;

  /** @type {TmuxDriver['pendingTurn']} Final retry for an unchanged draft. */
  retryTurn = null;

  /** @type {TmuxDriver['pendingTurn']} Read-only check for a late manual submission. */
  lateReceipt = null;

  /** @type {((snapshot: string) => string[] | null) | null} Verified Claude paste boundary. */
  croppedReply = null;

  /** @type {Set<string>} Work left pending for verification in this session. */
  unconfirmed = new Set();

  /** An alert says that some of it may not have arrived. */
  uncertain = false;

  #exitText = '';

  /** @type {PendingWork['requests']} */
  #wakeRequests = [];

  /** @type {string | null} */
  #exitProvider = null;

  /**
   * Creates the driver of one controller.
   *
   * @param {object} deps - What the driver works with
   * @param {OrchestratorRuntime} deps.runtime - The shared runtime
   * @param {SessionSetup} deps.setup - Prepares sessions
   * @param {(actions: GuardAction[]) => Promise<boolean>} deps.stands - Whether
   * the session goes on after the guard looked at it
   * @param {(reason: string) => Promise<void>} deps.relaunch - Controller launch policy
   * @param {Tmux} deps.tmux - The tmux session
   * @param {(ms: number) => Promise<void>} deps.sleep - Waits
   * @param {number} deps.typeDelayMs - The pause after typing, before Enter
   * @param {string} deps.nodePath - The Node.js binary that runs the launcher
   * @param {string} deps.launcherPath - The launcher script
   */
  constructor(deps) {
    this.runtime = deps.runtime;
    this.starts = new StartBackoff(deps.runtime);
    this.setup = deps.setup;
    this.tmux = deps.tmux;
    this.captureInput = inputReader(this.tmux);
    this.stands = deps.stands;
    this.relaunch = deps.relaunch;
    this.sleep = deps.sleep;
    this.typeDelayMs = deps.typeDelayMs;
    /** @type {[string, string]} */
    this.launcher = [deps.nodePath, deps.launcherPath];
    this.usage = new TranscriptUsage(deps.runtime);
  }

  /**
   * Records a session that just started: its start, its usage, and a fresh
   * guard.
   *
   * @param {Prepared} prepared - The prepared session
   * @param {{ reason: string, continued: boolean }} start - Why it started, and
   * whether it continues the last conversation
   * @returns {Promise<Session>} The session
   */
  async #recordStart(
    { adapter, account, build, settings },
    { reason, continued }
  ) {
    const { runtime } = this;
    const now = runtime.clock.now();
    const login = {
      accountId: account?.id ?? null,
      credential: account?.fingerprint,
    };
    const gated = build.gateCommand !== null;
    const target = {
      ...launchTarget({ ...settings, mode: 'tmux' }),
      // Told apart from a chosen model, yet not what the CLI picks by itself.
      ...(!settings.model && build.model && { defaultModel: build.model }),
      ...(!settings.effort &&
        build.effort && {
          defaultEffort: /** @type {Session['effort']} */ (build.effort),
        }),
    };
    await saveStart(runtime, adapter.id, {
      target,
      ...login,
      gated,
      hookCommands: commandsOf(build),
    });
    await runtime.kvSet('node', runtime.nodeId);
    runtime.launches += 1;
    this.captureInput = inputReader(this.tmux);
    resetReceipts(this);
    await endAlerts(
      runtime,
      'orchestrator.delivery_uncertain',
      'New session started'
    );
    // A new session on a limited account is limited too; busy or spending
    // tokens ends the pause, with one restored alert.
    const usageLimit = await carryPause(runtime, adapter.id, login.accountId);
    runtime.guard = {
      ...renewedGuardState(runtime.guard, now),
      continuedAt: continued ? now : 0,
      usageLimit,
    };
    runtime.lastError = null;
    await runtime.signIn.begin({ adopted: false, ...login });
    this.#exitText = '';
    this.#exitProvider = null;

    return {
      ...target,
      ...login,
      startedAt: now,
      reason,
      gated,
    };
  }

  /**
   * Launches a new session.
   *
   * @param {{ reason: string, resume: boolean }} options - Why, and whether to
   * continue the last conversation
   * @returns {Promise<void>}
   */
  async launch({ reason, resume }) {
    const { runtime } = this;
    await runtime.ensureMayStart();
    const current = await runtime.activeSettings();
    const started = await lastStart(runtime, current.provider);
    const prepared = await this.setup.prepare('tmux', {
      preferAccount: started?.accountId,
    });
    const accountId = prepared.account?.id ?? null;
    // The CLI keeps its conversations in the account's home, so one made under
    // another account cannot continue.
    const continued =
      resume && Boolean(started) && started.accountId === accountId;
    const pending = await runtime.gatherPending();
    const invocation = await buildInteractiveInvocation(runtime, prepared, {
      reason,
      continued,
      pending,
    });
    const cursor = await startTmuxSession(this, prepared, invocation);
    this.#wakeRequests = pending.requests;
    const session = await this.#recordStart(prepared, { reason, continued });
    const env = prepared.envFor(invocation);
    await this.usage.start(prepared.adapter, accountId, { cursor, env });
    runtime.session = session;
    runtime.log.info(
      { provider: prepared.adapter.id, reason, continued },
      'orchestrator session started'
    );
    await runtime.setState('starting', { reason });
  }

  /**
   * Takes over a session this node finds running after a daemon restart,
   * counting its usage where the last run stopped.
   *
   * @returns {Promise<Session>} The adopted session
   */
  async adopt() {
    const { runtime } = this;
    const { settings, started } = await paneStart(runtime);
    const counted = await this.usage.adopt(settings.provider);
    const accountId = started?.accountId ?? counted;
    const stale = await this.setup.staleHooks(settings, started?.hookCommands);
    await runtime.signIn.begin({ adopted: true, accountId });
    runtime.log.info('adopted the running orchestrator session');

    return {
      ...(started?.target ?? launchTarget(settings)),
      mode: 'tmux',
      accountId,
      credential: started?.credential,
      startedAt: runtime.clock.now(),
      reason: ADOPTED,
      // Without a record of its start the session is not known to have the
      // gate: with the gate on, it is restarted.
      gated: started?.gated === true,
      staleHooks: stale || isOpenSession(runtime, started),
    };
  }

  /**
   * @param {string} text - Message or automatic wake
   * @param {Wake} [wake] - Automatic delivery
   * @returns {Promise<"deferred" | "sent" | "uncertain">}
   * The delivery state, including deferral while the pane is unavailable.
   */
  async typeLine(text, wake) {
    const { session } = this.runtime;
    const hints = session
      ? this.runtime.getProvider(session.provider).paneHints
      : NO_PANE_HINTS;
    const down = await (session
      ? serverProblem(this.runtime, session.provider)
      : null);
    if (down) {
      return 'deferred';
    }

    const delivery = await submitLine(this, hints, text, wake);
    // Direct messages can observe activity between guard passes too.
    if (delivery !== 'sent') {
      this.runtime.guard.nudgesInRow = 0;
      this.runtime.guard.awaitingSince = null;
      this.runtime.guard.lastActivityAt = this.runtime.clock.now();
    }
    return delivery;
  }

  /**
   * Kills the session and launches a new one.
   *
   * @param {{ reason: string, by: string, launchReason: string }} restart
   * - Why, who, and what the new session is told
   * @returns {Promise<void>}
   */
  async #restart({ reason, by, launchReason }) {
    const { session, signIn } = this.runtime;
    await this.runtime.setState('starting', {
      reason: launchReason,
      accountId: signIn.signedIn ?? session?.accountId ?? null,
    });
    await this.kill();
    await this.runtime.logRestart(reason, by);
    await this.#autoStart(launchReason);
  }

  /**
   * Carries out one guard action.
   *
   * @param {GuardAction} action - The action
   * @param {GuardState} planned - Guard state after delivery
   * @returns {Promise<void>}
   */
  async #perform(action, planned) {
    if (action.type === 'alert') {
      await this.runtime.raise(action);

      return;
    }

    if (action.type === 'restart') {
      await this.#restart({
        reason: action.reason,
        by: 'guard',
        launchReason: `the guard restarted it (${action.reason})`,
      });

      return;
    }

    if (action.type === 'queued') {
      await deliverQueuedToPane(this, action);
      return;
    }
    await sendWake(this, action, planned);
  }

  /**
   * Launches a session unless the back-off says to wait.
   *
   * @param {string} reason - Why it starts
   * @returns {Promise<void>}
   */
  async #autoStart(reason) {
    if (this.starts.waiting) {
      const target = await this.runtime.activeSettings();
      if (target.mode === 'tmux') {
        return;
      }
    }

    try {
      await this.relaunch(reason);
    } catch (error) {
      this.runtime.lastError = /** @type {Error} */ (error).message;
      this.runtime.log.error(
        { err: error },
        'could not start the orchestrator'
      );
      await this.starts.failed(
        `The orchestrator does not start: ${this.runtime.lastError}`
      );
    }
  }

  /**
   * Handles a session that ended: a quick exit counts as a failed start; then a
   * new one starts.
   *
   * @param {number | null} code - The program's exit status
   * @returns {Promise<void>}
   */
  async #ended(code) {
    const { runtime } = this;
    const session = runtime.session;
    if (session && runtime.clock.now() - session.startedAt < QUICK_EXIT_MS) {
      runtime.lastError = quickExit(code, this.#exitText);
      await this.starts.failed(
        `The orchestrator exits right after starting (3 times in a row): ${runtime.lastError}. Check the provider CLI and its login: vespiary orchestrator status, vespiary doctor.`
      );
    } else if (session) {
      await this.starts.reset('Orchestrator started');
      runtime.log.info({ exitStatus: code }, 'the orchestrator session ended');
    }

    runtime.session = null;
    this.usage.clear();
    const reason = await runtime.startReason();
    await this.#autoStart(reason);
  }

  /**
   * Restarts a session whose gate no longer matches the settings: only a new
   * session can add or drop it.
   *
   * @param {Session} session - The running session
   * @returns {Promise<boolean>} True when the guard must stop for a hook refresh
   */
  async #restartForGate(session) {
    const action = await hookRefresh(this, session);
    if (action === 'restart') {
      const reason = 'refreshing session hooks';
      await this.#restart({ reason, by: 'settings', launchReason: reason });
    }
    return action !== 'keep';
  }

  /**
   * Runs the guard over the live pane.
   *
   * @param {Session} session - The running session
   * @param {boolean} activity - It spent tokens since the last tick
   * @returns {Promise<{ result: GuardResult, view: PaneView, pending: PendingWork }>} The guard's
   * verdict and what the pane shows
   */
  async #watch(session, activity) {
    const { runtime } = this;
    const settings = await runtime.orchestratorSettings();
    const messaging = await runtime.services.settings.get('messaging');
    const provider = runtime.getProvider(session.provider);
    const { now, view, text, observation } = await readForGuard(
      this,
      provider,
      activity
    );
    if (this.#wakeRequests.length && view.ready && !blocksTyping(view)) {
      await runtime.services.requests.recordWake(this.#wakeRequests);
      this.#wakeRequests = [];
    }
    if (view.ready && !blocksTyping(view)) {
      await detectDecision(runtime, finalPaneReply(text, provider));
    }
    const gathered = await runtime.gatherPending();
    await settleUncertain(this, gathered.approvals);
    const pending = {
      ...gathered,
      approvals: gathered.approvals.filter(
        ({ ref }) => !this.unconfirmed.has(ref)
      ),
    };
    const observed = await runtime.signIn.observe(session, view, observation);
    const result = evaluateGuard({
      now,
      state: runtime.guard,
      observation: observed,
      pending,
      settings: settings.guard,
      dialogAlertMs: messaging.approvals.timeoutSec * 1000,
    });
    const next = beforeDelivery(runtime.guard, result);
    await observeAccount(runtime, next, observed);
    runtime.observe(result.idleMs, gathered, {
      busy: view.busy,
      dialog: view.dialog || view.prompt !== null,
    });

    return { result, view, pending };
  }

  /**
   * Handles a pane that is gone or whose program exited: keeps what it showed,
   * then starts a new session.
   *
   * @param {PaneState | null} pane - The pane's state
   * @returns {Promise<void>}
   */
  async #paneGone(pane) {
    await this.usage.collect();

    if (pane) {
      this.#exitProvider = this.runtime.session?.provider ?? null;
      this.#exitText = await maskedCapture(this.tmux, EXIT_LINES).catch(
        () => ''
      );
      await this.tmux.killSession();
    }

    await this.#ended(pane?.exitStatus ?? null);
  }

  /**
   * One guard pass over the pane.
   * @param {PaneState | null} pane - Null only after confirmed absence
   *
   * @returns {Promise<void>}
   */
  async tick(pane) {
    const { runtime } = this;
    if (!pane || pane.dead) {
      await this.#paneGone(pane);

      return;
    }

    if (!runtime.session) {
      runtime.session = await this.adopt();
    }

    const session = runtime.session;
    const refreshing = await this.#restartForGate(session);
    if (refreshing) {
      return;
    }

    if (runtime.clock.now() - session.startedAt >= QUICK_EXIT_MS) {
      await this.starts.reset('Orchestrator started');
    }

    const activity = await this.usage.collect();
    const { result, view, pending } = await this.#watch(session, activity);
    const stands = await this.stands(result.actions);
    if (!stands) {
      return;
    }
    const sent = await deliverQueuedToPane(this);
    if (sent) {
      return;
    }
    await manageDoctor(this, result, pending, activity || view.busy);
    if (runtime.session !== session) {
      return;
    }
    for (const action of result.actions) {
      await this.#perform(action, result.state);
    }

    if (result.actions.some(action => action.type === 'restart')) {
      return;
    }

    await runtime.publishState(view, result);
  }

  /**
   * Ends the session, counting its last usage first.
   *
   * @returns {Promise<void>}
   */
  async kill() {
    await this.usage.collect();
    await this.tmux.killSession();
    this.usage.clear();
  }

  /**
   * What the last session showed when it exited, and the provider it ran, for
   * `pane` once tmux has let it go.
   *
   * @returns {{ text: string, provider: string | null }} The pane's last text
   */
  exitSnapshot() {
    return { text: this.#exitText, provider: this.#exitProvider };
  }
}
