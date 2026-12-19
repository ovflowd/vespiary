import { readCapture } from './classifier.mjs';
import {
  EXIT_LINES,
  FAILED_STARTS_ALERT,
  QUICK_EXIT_MS,
  START_BACKOFF_MS,
  STARTING_GRACE_MS,
} from './constants.mjs';
import { evaluateGuard } from './guard.mjs';
import * as panes from './pane.mjs';
import { submitLine } from './tmux-input.mjs';
import { describeQuickExit as quickExit } from './tmux-launch.mjs';
import { TmuxSession } from './tmux-session.mjs';
import { deliverQueuedToPane } from './wake-events.mjs';
import { beforeDelivery, sendWake } from './wake.mjs';

/**
 * @import {
 *   GuardAction,
 *   GuardResult,
 *   GuardState,
 *   PaneState,
 *   PaneView,
 *   Session,
 * } from './types.d.ts'
 */

/**
 * Runs the orchestrator's interactive CLI in tmux: launches it, types into it,
 * watches its pane with the guard, relaunches it when it ends, and counts its
 * tokens from the CLI's transcripts.
 */
export class TmuxDriver extends TmuxSession {
  #quickExits = 0;

  #nextStartAt = 0;

  /**
   * @param {string} text - Message or automatic wake
   * @param {string} [recover] - Exact stuck input
   */
  async typeLine(text, recover) {
    const settings = await this.runtime.activeSettings();
    const hints = this.runtime.getProvider(settings.provider).paneHints;

    const delivery = await submitLine(this, hints, text, recover);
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
    await this.kill();
    await this.runtime.logRestart(reason, by);
    await this.relaunch(launchReason);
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

    await sendWake(this, action, planned);
  }

  /**
   * Counts a failed start, backs off before the next one, and marks the
   * orchestrator failed, alerting the humans when it keeps failing.
   *
   * @param {number} now - The current time
   * @param {string} alertText - The alert, should this failure reach the
   * threshold
   * @returns {Promise<void>}
   */
  async #failed(now, alertText) {
    this.#quickExits += 1;
    const step = Math.min(this.#quickExits, START_BACKOFF_MS.length - 1);
    this.#nextStartAt = now + (START_BACKOFF_MS[step] ?? 0);
    await this.runtime.setState('failed', { error: this.runtime.lastError });

    if (this.#quickExits === FAILED_STARTS_ALERT) {
      await this.runtime.alert('orchestrator.failed', 'error', alertText);
    }
  }

  /**
   * Launches a session unless the back-off says to wait.
   *
   * @param {string} reason - Why it starts
   * @returns {Promise<void>}
   */
  async #autoStart(reason) {
    const now = this.runtime.clock.now();
    if (now < this.#nextStartAt) {
      const target = await this.runtime.activeSettings();
      if (target.mode === 'tmux') {
        return;
      }
    }

    try {
      await this.relaunch(reason);
      this.#nextStartAt = 0;
    } catch (error) {
      this.runtime.lastError = /** @type {Error} */ (error).message;
      this.runtime.log.error(
        { err: error },
        'could not start the orchestrator'
      );
      await this.#failed(
        now,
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
      runtime.lastError = quickExit(code, this.exitText);
      await this.#failed(
        runtime.clock.now(),
        `The orchestrator exits right after starting (3 times in a row): ${runtime.lastError}. Check the provider CLI and its login: vespiary orchestrator status, vespiary doctor.`
      );
    } else if (session) {
      this.#quickExits = 0;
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
   * @returns {Promise<boolean>} True when it restarted
   */
  async #restartForGate(session) {
    const security = await this.runtime.services.settings.get('security');
    if (!session.staleHooks && session.gated === security.gate.enabled) {
      return false;
    }

    const reason = 'refreshing session hooks';
    await this.#restart({ reason, by: 'settings', launchReason: reason });

    return true;
  }

  /**
   * Runs the guard over the live pane.
   *
   * @param {Session} session - The running session
   * @param {boolean} activity - It spent tokens since the last tick
   * @returns {Promise<{ result: GuardResult, view: PaneView }>} The guard's
   * verdict and what the pane shows
   */
  async #watch(session, activity) {
    const { runtime } = this;
    const settings = await runtime.orchestratorSettings();
    const messaging = await runtime.services.settings.get('messaging');
    const provider = runtime.getProvider(session.provider);
    const { text, view, input, stuckInput, state } = await readCapture(
      this,
      session.provider
    );
    const now = runtime.clock.now();
    const pending = await runtime.gatherPending();
    const accountReady = await runtime.accountReady(session, view.screen);
    const result = evaluateGuard({
      now,
      state: runtime.guard,
      observation: {
        alive: true,
        ready: view.ready,
        stuckInput,
        draft: Boolean(input && !stuckInput) || state === 'context-full',
        unreadable: input === null,
        busy: view.busy,
        dialog: view.dialog,
        signature: panes.paneSignature(text),
        limited: view.limited,
        activity,
        screen: view.screen,
        prompt: view.prompt && {
          cli: provider.label,
          title: view.prompt.title,
          options: view.prompt.options,
        },
        accountReady,
      },
      pending,
      settings: settings.guard,
      dialogAlertMs: messaging.approvals.timeoutSec * 1000,
    });
    runtime.guard = beforeDelivery(runtime.guard, result);
    await runtime.publishUsageLimit();
    runtime.observe(result.idleMs, pending, {
      busy: view.busy,
      dialog: view.dialog || view.prompt !== null,
    });

    return { result, view };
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
      this.exitProvider = this.runtime.session?.provider ?? null;
      this.exitText = await panes
        .maskedCapture(this.tmux, EXIT_LINES)
        .catch(() => '');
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
    const restarted = await this.#restartForGate(session);
    if (restarted) {
      return;
    }

    if (runtime.clock.now() - session.startedAt >= QUICK_EXIT_MS) {
      this.#quickExits = 0;
    }

    const activity = await this.usage.collect();
    const sent = await deliverQueuedToPane(this);
    if (sent) {
      return;
    }
    const { result, view } = await this.#watch(session, activity);
    for (const action of result.actions) {
      await this.#perform(action, result.state);
    }

    if (result.actions.some(action => action.type === 'restart')) {
      return;
    }

    const starting =
      runtime.state === 'starting' &&
      !view.busy &&
      !view.ready &&
      result.idleMs < STARTING_GRACE_MS;
    if (runtime.guard.wakeReason === 'nudge pending submit') {
      await runtime.setState('nudge pending submit');
      return;
    }
    const status =
      result.status === 'nudge pending submit' ? 'idle' : result.status;
    await runtime.setState(starting ? 'starting' : status);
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
   * Forgets failed starts, so the next start runs at once.
   *
   * @returns {void}
   */
  resetBackoff() {
    this.#nextStartAt = 0;
    this.#quickExits = 0;
  }

  /**
   * What the last session showed when it exited, and the provider it ran, for
   * `pane` once tmux has let it go.
   *
   * @returns {{ text: string, provider: string | null }} The pane's last text
   */
  exitSnapshot() {
    return { text: this.exitText, provider: this.exitProvider };
  }
}
