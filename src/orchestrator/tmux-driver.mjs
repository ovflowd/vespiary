import { unavailable } from '#core/errors.mjs';
import { commandsOf } from '#security/deployed-hooks.mjs';

import {
  ADOPTED,
  EXIT_LINES,
  FAILED_STARTS_ALERT,
  MAX_TYPED_LINE,
  NO_PANE_HINTS,
  PANE_LINES,
  QUICK_EXIT_MS,
  START_BACKOFF_MS,
  STARTING_GRACE_MS,
} from './constants.mjs';
import { evaluateGuard, initialGuardState, markTyped } from './guard.mjs';
import { launchTarget } from './instances.mjs';
import { blocksTyping, classifyPane, paneSignature } from './pane.mjs';
import {
  buildInteractiveInvocation,
  describeQuickExit as quickExit,
  startTmuxSession,
} from './tmux-launch.mjs';
import { TranscriptUsage } from './transcript-usage.mjs';

/** @import { OrchestratorRuntime } from './runtime.mjs' */
/** @import { SessionSetup } from './setup.mjs' */
/**
 * @import {
 *   GuardAction,
 *   GuardResult,
 *   PaneState,
 *   PaneView,
 *   Prepared,
 *   Session,
 *   Tmux,
 * } from './types.d.ts'
 */

/**
 * Runs the orchestrator's interactive CLI in tmux: launches it, types into it,
 * watches its pane with the guard, relaunches it when it ends, and counts its
 * tokens from the CLI's transcripts.
 */
export class TmuxDriver {
  #quickExits = 0;

  #nextStartAt = 0;

  #exitText = '';

  /** @type {string | null} */
  #exitProvider = null;

  /**
   * Creates the driver of one controller.
   *
   * @param {object} deps - What the driver works with
   * @param {OrchestratorRuntime} deps.runtime - The shared runtime
   * @param {SessionSetup} deps.setup - Prepares sessions
   * @param {(reason: string) => Promise<void>} deps.relaunch - Controller launch policy
   * @param {Tmux} deps.tmux - The tmux session
   * @param {(ms: number) => Promise<void>} deps.sleep - Waits
   * @param {number} deps.typeDelayMs - The pause after typing, before Enter
   * @param {string} deps.nodePath - The Node.js binary that runs the launcher
   * @param {string} deps.launcherPath - The launcher script
   */
  constructor(deps) {
    this.runtime = deps.runtime;
    this.setup = deps.setup;
    this.tmux = deps.tmux;
    this.relaunch = deps.relaunch;
    this.sleep = deps.sleep;
    this.typeDelayMs = deps.typeDelayMs;
    /** @type {[string, string]} */
    this.launcher = [deps.nodePath, deps.launcherPath];
    this.usage = new TranscriptUsage(deps.runtime);
  }

  /**
   * The key the start of a provider's session is saved under.
   *
   * @param {string} providerId - The provider
   * @returns {string} The key
   */
  #startedKey(providerId) {
    return `started:${this.runtime.nodeId}:${providerId}`;
  }

  /**
   * Records a session that just started: its start, its usage, and a fresh
   * guard.
   *
   * @param {Prepared} prepared - The prepared session
   * @param {string} reason - Why it started
   * @returns {Promise<Session>} The session
   */
  async #recordStart({ adapter, account, build, settings }, reason) {
    const { runtime } = this;
    const accountId = account?.id ?? null;
    const gated = build.gateCommand !== null;
    const target = launchTarget({ ...settings, mode: 'tmux' });
    await runtime.kvSet(this.#startedKey(adapter.id), {
      target,
      accountId,
      gated,
      hookCommands: commandsOf(build),
    });
    await runtime.kvSet('node', runtime.nodeId);
    runtime.launches += 1;
    runtime.guard = {
      ...initialGuardState(runtime.clock.now()),
      lastRestartAt: runtime.guard.lastRestartAt,
      alerts: runtime.guard.alerts,
      // A new session on a limited account is limited too; busy or spending
      // tokens ends the pause, with one restored alert.
      usageLimit: runtime.guard.usageLimit,
    };
    runtime.lastError = null;
    this.#exitText = '';
    this.#exitProvider = null;

    return {
      ...target,
      accountId,
      startedAt: runtime.clock.now(),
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
    const leading = await runtime.stillLeader(
      'starting the orchestrator session'
    );
    if (!leading) {
      throw unavailable('this node no longer leads the cluster');
    }

    const current = await runtime.activeSettings();
    const started = await runtime.kvGet(this.#startedKey(current.provider));
    const prepared = await this.setup.prepare('tmux', {
      preferAccount: started?.accountId,
    });
    const accountId = prepared.account?.id ?? null;
    // The CLI keeps its conversations in the account's home, so one made under
    // another account cannot continue.
    const continued =
      resume && Boolean(started) && started.accountId === accountId;
    const invocation = await buildInteractiveInvocation(runtime, prepared, {
      reason,
      continued,
    });
    const cursor = await startTmuxSession(this, prepared, invocation);
    const session = await this.#recordStart(prepared, reason);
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
  async #adopt() {
    const { runtime } = this;
    const settings = await runtime.orchestratorSettings();
    const started = await runtime.kvGet(this.#startedKey(settings.provider));
    const accountId = await this.usage.adopt(settings.provider);
    const stale = await this.setup.staleHooks(settings, started?.hookCommands);
    runtime.log.info('adopted the running orchestrator session');

    return {
      ...(started?.target ?? launchTarget(settings)),
      mode: 'tmux',
      accountId,
      startedAt: runtime.clock.now(),
      reason: ADOPTED,
      // Without a record of its start the session is not known to have the
      // gate: with the gate on, it is restarted.
      gated: started?.gated === true,
      staleHooks: stale,
    };
  }

  /**
   * What the pane shows, read with the running provider's hints.
   *
   * @param {string} text - A pane snapshot
   * @returns {PaneView} What it shows
   */
  #classify(text) {
    const { session } = this.runtime;
    const hints = session
      ? this.runtime.getProvider(session.provider).paneHints
      : NO_PANE_HINTS;

    return classifyPane(text, hints, this.runtime.clock.now());
  }

  /**
   * Types a message and presses Enter, unless a dialog or a sign-in or
   * first-run screen is (or becomes) visible: a keypress could answer it. A
   * short single line is typed; longer or multi-line text is pasted whole, so
   * newlines don't press Enter early and nothing is cut.
   *
   * @param {string} text - The message
   * @returns {Promise<boolean>} True when it was sent
   */
  async typeLine(text) {
    const before = await this.tmux.capture({ lines: PANE_LINES });
    if (blocksTyping(this.#classify(before))) {
      return false;
    }

    const leading = await this.runtime.stillLeader(
      'typing into the orchestrator'
    );
    if (!leading) {
      return false;
    }

    await this.tmux.sendKeys('C-u');
    if (text.includes('\n') || text.length > MAX_TYPED_LINE) {
      await this.tmux.pasteText(text);
    } else {
      await this.tmux.sendLiteral(text);
    }

    await this.sleep(this.typeDelayMs);
    const typed = await this.tmux.capture({ lines: PANE_LINES });
    if (blocksTyping(this.#classify(typed))) {
      // The typed text itself can read as a screen (a pasted sign-in menu
      // hides the prompt), and left in the input box it would block every
      // later try, so clear it; C-u only edits a line, it answers nothing.
      await this.tmux.sendKeys('C-u');

      return false;
    }

    await this.tmux.sendKeys('Enter');
    await this.sleep(this.typeDelayMs);
    const after = await this.tmux
      .capture({ lines: PANE_LINES })
      .catch(() => null);
    this.runtime.guard = markTyped(
      this.runtime.guard,
      after === null ? null : paneSignature(after)
    );

    return true;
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
   * @returns {Promise<void>}
   */
  async #perform(action) {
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

    const typed = await this.typeLine(action.text);
    if (!typed) {
      return;
    }

    const nudge = action.type === 'nudge';
    if (nudge) {
      this.runtime.decidedApprovals.clear();
    }

    await this.runtime.logNudge({
      reason: nudge ? 'work' : 'heartbeat',
      jobIds: nudge ? action.jobIds : [],
    });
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
      runtime.lastError = quickExit(code, this.#exitText);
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
    const text = await this.tmux.capture({ lines: PANE_LINES });
    const now = runtime.clock.now();
    const provider = runtime.getProvider(session.provider);
    const view = classifyPane(text, provider.paneHints, now);
    const pending = await runtime.gatherPending();
    const accountReady = await runtime.accountReady(session, view.screen);
    const result = evaluateGuard({
      now,
      state: runtime.guard,
      observation: {
        alive: true,
        busy: view.busy,
        dialog: view.dialog,
        signature: paneSignature(text),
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
    runtime.guard = result.state;
    await runtime.publishUsageLimit();
    runtime.observe(result.idleMs, result.pending, {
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
      this.#exitProvider = this.runtime.session?.provider ?? null;
      this.#exitText = await this.tmux
        .capture({ lines: EXIT_LINES })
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
      runtime.session = await this.#adopt();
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
    const { result, view } = await this.#watch(session, activity);
    for (const action of result.actions) {
      await this.#perform(action);
    }

    if (result.actions.some(action => action.type === 'restart')) {
      return;
    }

    const starting =
      runtime.state === 'starting' &&
      !view.busy &&
      !view.ready &&
      result.idleMs < STARTING_GRACE_MS;
    await runtime.setState(starting ? 'starting' : result.status);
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
    return { text: this.#exitText, provider: this.#exitProvider };
  }
}
