import { setTimeout as sleep } from 'node:timers/promises';

import { MAIN_ORCHESTRATOR } from '#config/sections/agents.mjs';
import { actorName } from '#core/actors.mjs';
import { conflict, unavailable } from '#core/errors.mjs';
import { localUrl } from '#core/net.mjs';
import { every } from '#core/schedule.mjs';
import { getProvider as lookup } from '#providers/registry.mjs';

import { pauseStands, reconcileAccount } from './account.mjs';
import { chatViewOf } from './chat-view.mjs';
import {
  DISABLED,
  NOT_HERE,
  PANE_VIEW_LINES,
  STOPPED,
  TICK_MS,
  TYPE_DELAY_MS,
  WAKE_DEBOUNCE_MS,
} from './constants.mjs';
import { subscribeEvents } from './controller-events.mjs';
import { soloCoordinator } from './coordinator.mjs';
import { doctorSummary } from './doctor-policy.mjs';
import { manualRoute } from './failover.mjs';
import { usageLimitedOf } from './guard.mjs';
import { HeadlessDriver } from './headless-driver.mjs';
import { turnStatus } from './headless.mjs';
import { statusTarget, identityOf } from './instances.mjs';
import { LAUNCHER_PATH } from './launch.mjs';
import { manualWake } from './manual-wake.mjs';
import { maskedCapture, viewableCapture } from './pane-capture.mjs';
import { takeRoute } from './provider-route.mjs';
import { OrchestratorRuntime } from './runtime.mjs';
import { SessionProbe } from './session-probe.mjs';
import { providerReady, SessionSetup } from './setup.mjs';
import { TmuxDriver } from './tmux/driver.mjs';
import { sessionWindows } from './windows-poll.mjs';

/** @import { ProviderRoute } from './failover-types.d.ts' */
/** @import { ConsoleSize } from '#web/lib/console-size.mjs' */
/** @import { Settings } from '#config/types.d.ts' */
/**
 * @import {
 *   Actor,
 *   GuardAction,
 *   OrchestratorDeps,
 *   OrchestratorStatus,
 * } from './types.d.ts'
 */

/**
 * The orchestrator controller: runs the selected provider in tmux (or as
 * headless turns), keeps it awake with the guard policy, types the owner's chat
 * messages in, and hands over on failover with a resume prompt. The tmux and
 * headless drivers do the session work; this composes them, follows events and
 * settings, and serves the API.
 */
export class Orchestrator {
  /** @type {(() => void)[]} */
  #unsubscribers = [];

  /** @type {NodeJS.Timeout | undefined} */
  #timer;

  /**
   * Creates the controller of this node.
   *
   * @param {OrchestratorDeps} deps - What the controller works with
   */
  constructor(deps) {
    const { ctx, tmux, probeAlertMs, getProvider = lookup } = deps;
    const identity = identityOf(deps.id ?? MAIN_ORCHESTRATOR, ctx.paths);
    const coordinator = deps.coordinator ?? soloCoordinator(ctx);
    const runtime = new OrchestratorRuntime({
      ctx,
      getProvider,
      identity,
      coordinator,
    });
    const setup = new SessionSetup({
      ctx,
      getProvider,
      apiUrl:
        deps.apiUrl ??
        ctx.url() ??
        localUrl(ctx.config.listen.host, ctx.config.listen.port),
      env: deps.env ?? process.env,
      identity,
      settingsOf: runtime.activeSettings.bind(runtime),
    });
    /**
     * @param {GuardAction[]} actions - What the guard asks for
     * @returns {Promise<boolean>}
     * Whether the current pause still applies after the queued guard actions.
     */
    const stands = actions => pauseStands(this, actions);
    this.id = identity.id;
    this.coordinator = coordinator;
    this.ctx = ctx;
    this.runtime = runtime;
    this.setup = setup;
    this.tmux = tmux;
    this.tmuxDriver = new TmuxDriver({
      runtime,
      setup,
      stands,
      tmux,
      relaunch: this.launch.bind(this),
      sleep: deps.sleep ?? sleep,
      typeDelayMs: deps.typeDelayMs ?? TYPE_DELAY_MS,
      nodePath: deps.nodePath ?? process.execPath,
      launcherPath: deps.launcherPath ?? LAUNCHER_PATH,
    });
    this.headless = new HeadlessDriver({
      runtime,
      setup,
      stands,
      spawn: deps.spawn,
      wakeDebounceMs: deps.wakeDebounceMs ?? WAKE_DEBOUNCE_MS,
    });
    this.probe = new SessionProbe(runtime, this.headless, tmux, probeAlertMs);
    this.tickMs = deps.tickMs ?? TICK_MS;
  }

  /**
   * Ends the running session or turn.
   *
   * @returns {Promise<void>}
   */
  async stopCurrent() {
    if (this.headless.probe() !== 'absent') {
      const stopped = await this.headless.abort();
      if (!stopped) {
        return;
      }
    } else {
      await this.tmuxDriver.kill();
    }
    this.runtime.session = null;
  }

  /**
   * A guard restart retains its session. Manual restarts and recovery after
   * exit clear it first, so the saved mode takes effect.
   * @param {string} reason - Why the session starts
   * @returns {Promise<void>}
   */
  async launch(reason) {
    const previous = await this.probe.check();
    if (previous.state !== 'absent') {
      return;
    }
    const target = await this.runtime.activeSettings();
    if (target.mode !== 'headless') {
      return this.tmuxDriver.launch({ reason, resume: true });
    }
    await this.headless.launch(target, reason);
    await this.tmuxDriver.starts.reset('Orchestrator started');
  }

  /**
   * One guard pass, run serially with the other session work.
   *
   * @returns {Promise<void>}
   */
  async #tickNow() {
    const { runtime } = this;
    if (!runtime.active) {
      return;
    }

    const settings = await runtime.orchestratorSettings();
    if (!settings.enabled || runtime.manualStop) {
      const leftover = await this.tmux.paneState();
      if (runtime.session || this.headless.probe() !== 'absent' || leftover) {
        await this.stopCurrent();
      }

      const reason = runtime.manualStop
        ? 'stopped by a human'
        : 'disabled in the settings';
      await this.tmuxDriver.starts.reset(`Orchestrator ${reason}`);
      await runtime.setState('stopped', { reason });

      return;
    }

    const current = await this.probe.check();
    if (current.state === 'unknown') {
      return;
    }
    if (this.headless.running) {
      // The account check can end this pass, and the turn may be stuck.
      await this.headless.tick();
    }
    const ready = await reconcileAccount(this, settings, current);
    if (!ready) {
      return;
    }
    if (current.state === 'headless') {
      await this.headless.tick();
    } else {
      await this.tmuxDriver.tick(
        current.state === 'present' ? current.pane : null
      );
    }

    await runtime.saveGuard();
  }

  /**
   * One guard pass. Public so tests drive it with a manual clock.
   *
   * @returns {Promise<void>}
   */
  tick() {
    return this.runtime.serial(() => this.#tickNow());
  }

  /**
   * Logs a guard pass that failed.
   *
   * @param {unknown} error - Why it failed
   * @returns {void}
   */
  #tickFailed(error) {
    this.runtime.log.error({ err: error }, 'orchestrator tick failed');
  }

  /**
   * Runs a guard pass in the background, logging its failure.
   *
   * @returns {Promise<void>}
   */
  async #tickInBackground() {
    try {
      await this.tick();
    } catch (error) {
      this.#tickFailed(error);
    }
  }

  /**
   * Refuses an action off the node that runs the orchestrator.
   *
   * @returns {void}
   */
  #ensureActive() {
    if (!this.runtime.active) {
      throw unavailable(NOT_HERE);
    }
  }

  /**
   * Refuses a nudge while the orchestrator is disabled or cannot run.
   *
   * @returns {Promise<void>}
   */
  async #ensureReady() {
    const settings = await this.runtime.activeSettings();
    if (!settings.enabled) {
      throw conflict(DISABLED);
    }

    const ready = await providerReady(this.runtime, settings);
    if (!ready) {
      throw conflict('Check provider settings and terms in the dashboard');
    }
  }

  /**
   * Starts the controller: this node became the leader.
   *
   * @returns {Promise<void>}
   */
  async start() {
    if (this.runtime.active) {
      return;
    }

    this.runtime.active = true;
    this.coordinator.join(this.runtime.member());
    await this.runtime.restore();
    if (!this.runtime.active) {
      // Stopped meanwhile: nothing would end what starts below.
      return;
    }

    this.#unsubscribers = subscribeEvents(this);

    if (this.tickMs > 0) {
      this.#timer = every(
        this.tickMs,
        () => this.tick(),
        error => this.#tickFailed(error)
      );
      void this.#tickInBackground();
    }
  }

  /**
   * Leadership lost: stop this node's session so two orchestrators never run.
   * Daemon shutdown while still leader: leave the tmux session running; the
   * next start adopts it.
   *
   * @returns {Promise<void>}
   */
  async stop() {
    const { runtime } = this;
    if (!runtime.active) {
      return;
    }

    runtime.active = false;
    this.coordinator.leave(this.id);
    clearInterval(this.#timer);

    for (const unsubscribe of this.#unsubscribers) {
      unsubscribe();
    }

    this.#unsubscribers = [];
    this.headless.halt();
    const keepSession =
      this.ctx.isLeader() && runtime.session?.mode !== 'headless';
    await runtime.serial(async () => {
      if (!keepSession) {
        await this.stopCurrent();
      }
    });
    await runtime.saveGuard().catch(() => {});
    runtime.session = null;
    runtime.state = 'stopped';
  }

  /**
   * Ends this orchestrator for good, as it was removed from the settings: its
   * session, its controller and its token.
   *
   * @returns {Promise<void>}
   */
  async retire() {
    await this.runtime.serial(() => this.stopCurrent());
    await this.stop();
    await this.runtime.services.tokens.revokeScope(this.runtime.identity.scope);
  }

  /**
   * The orchestrator's status for the API.
   *
   * @returns {Promise<OrchestratorStatus>} The status
   */
  async status() {
    const { runtime } = this;
    const settings = await runtime.orchestratorSettings();
    const { session, lastObservation, guard } = runtime;
    const usageWindows = await sessionWindows(runtime, settings.provider);

    const usageToday = await runtime.usageToday();

    return {
      id: this.id,
      doctor: session?.mode === 'tmux' ? doctorSummary(guard.doctor) : null,
      state: runtime.state,
      since: runtime.stateSince,
      active: runtime.active,
      leader: this.ctx.isLeader(),
      node: runtime.nodeId,
      enabled: settings.enabled,
      stoppedManually: runtime.manualStop,
      ...statusTarget(settings, session, runtime.route),
      session: session ? { ...session, credential: undefined } : null,
      busy: lastObservation.busy,
      dialog: lastObservation.dialog,
      screen: lastObservation.screen,
      idleSec: Math.round(lastObservation.idleMs / 1000),
      pending: lastObservation.pending,
      wakeReason: guard.wakeReason,
      lastNudgeAt: guard.lastNudgeAt || null,
      lastHeartbeatAt: guard.lastHeartbeatAt || null,
      lastRestartAt: guard.lastRestartAt || null,
      nudgesInRow: guard.nudgesInRow,
      usageLimited: usageLimitedOf(guard.usageLimit),
      usageWindows,
      error: this.probe.error ?? runtime.lastError,
      ...turnStatus(this.headless),
      attach: { socket: this.tmux.socket, session: this.tmux.session },
      usageToday,
      claims: this.coordinator.load(this.id),
    };
  }

  /**
   * Where a start by hand runs, refusing it when nothing can. Clears a manual
   * stop and looks for the CLIs again.
   *
   * @returns {Promise<ProviderRoute>}
   * The provider and account route selected for the launch.
   */
  async #startRoute() {
    this.#ensureActive();
    this.setup.redetectNext();
    const route = await manualRoute(this);
    await this.runtime.setManualStop(false);

    return route;
  }

  /**
   * Starts the session a human asked for, clearing a manual stop.
   *
   * @param {Actor} actor - Who started it
   * @returns {Promise<OrchestratorStatus>} The status
   */
  async startSession(actor) {
    const route = await this.#startRoute();
    await this.runtime.serial(async () => {
      const current = await this.probe.check();
      if (current.state !== 'absent') {
        return;
      }
      this.runtime.session = null;
      await this.tmuxDriver.starts.reset('Orchestrator started by hand');
      await takeRoute(this.runtime, route);
      await this.launch(`${actorName(actor.by)} started it`);
    });

    return this.status();
  }

  /**
   * Stops the session by hand; it stays stopped until a human starts it.
   *
   * @param {Actor} actor - Who stopped it
   * @returns {Promise<OrchestratorStatus>} The status
   */
  async stopSession(actor) {
    this.#ensureActive();
    await this.runtime.setManualStop(true);
    await this.runtime.serial(async () => {
      await this.stopCurrent();
      await this.runtime.setState('stopped', {
        reason: `stopped by ${actorName(actor.by)}`,
      });
    });

    return this.status();
  }

  /**
   * Restarts the session by hand.
   *
   * @param {Actor} actor - Who restarted it
   * @returns {Promise<OrchestratorStatus>} The status
   */
  async restart(actor) {
    const { runtime } = this;
    const route = await this.#startRoute();
    await this.probe.restart(async () => {
      await this.stopCurrent();
      // A turn that did not stop still runs where it was sent.
      if (!runtime.session) {
        await takeRoute(runtime, route);
      }
      await runtime.logRestart('manual', actor.by);
      runtime.guard = { ...runtime.guard, lastRestartAt: runtime.clock.now() };

      await this.launch(`${actorName(actor.by)} restarted it`);
    });

    return this.status();
  }

  /**
   * Wakes the orchestrator now: with `text`, that line (marked as from this
   * admin); without, the standard nudge for the waiting work, or a heartbeat
   * when nothing waits. Refused while it is disabled or stopped, so a nudge
   * never starts an agent the owner switched off. A prompt that cannot take it
   * now gets it once it is free.
   *
   * @param {{ by: string, text?: string }} options - Who nudges, and their text
   * @returns {Promise<{ ok: true, queued?: true }>} Done, or queued
   */
  async nudge({ by, text }) {
    this.#ensureActive();
    const queued = await this.runtime.serial(async () => {
      await this.#ensureReady();
      if (this.runtime.manualStop) {
        throw conflict(STOPPED);
      }
      return manualWake(this.tmuxDriver, this.headless, { by, text });
    });

    return queued ? { ok: true, queued } : { ok: true };
  }

  /**
   * @param {ConsoleSize} [size] - Omit to restore the detached size
   * @returns {Promise<boolean>} Whether a human controls the window
   */
  async resizeConsole(size) {
    this.#ensureActive();
    const settings = await this.runtime.activeSettings();
    if (settings.mode !== 'tmux' || !this.tmux.resize) {
      return false;
    }
    const { resizeToFitViewer, defaultSize } = settings.console;
    return this.tmux.resize(resizeToFitViewer && size ? size : defaultSize);
  }

  /**
   * The session's terminal (tmux), or the text of the running or last turn
   * (headless); once a tmux session has ended, what it showed when it exited.
   * The chat view leaves out the CLI's input box and what it shows around it.
   *
   * @param {{ lines?: number, ansi?: boolean, view?: 'raw' | 'chat' }} [options] - How many
   * lines of the terminal, and whether to keep only the conversation
   * @returns {Promise<{ text: string, columns?: number,height?:number, mode: 'tmux' | 'headless' }>} The text
   */
  async pane({ lines = PANE_VIEW_LINES, ansi, view } = {}) {
    this.#ensureActive();
    const settings = await this.runtime.activeSettings();
    if (settings.mode === 'headless') {
      return { text: this.headless.console.text(ansi), mode: 'headless' };
    }

    const state = await this.tmux.paneState();
    let { text, provider } = this.tmuxDriver.exitSnapshot();
    if (state) {
      text = await maskedCapture(this.tmux, lines, ansi);
      text = ansi ? text : viewableCapture(text);
      provider = this.runtime.session?.provider ?? null;
    }

    if (view === 'chat') {
      text = chatViewOf(text, provider, this.runtime.getProvider);
    }

    const { columns, height } = state ?? {};
    return { text, columns, height, mode: 'tmux' };
  }
}

/**
 * Creates the orchestrator controller of this node.
 *
 * @param {OrchestratorDeps} deps - What the controller works with
 * @returns {Orchestrator} The controller
 */
export const createOrchestrator = deps => new Orchestrator(deps);
