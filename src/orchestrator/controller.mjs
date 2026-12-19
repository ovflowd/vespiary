import { setTimeout as sleep } from 'node:timers/promises';

import { MAIN_ORCHESTRATOR } from '#config/sections/agents.mjs';
import { conflict, unavailable } from '#core/errors.mjs';
import { localUrl } from '#core/net.mjs';
import { every } from '#core/schedule.mjs';
import { getProvider as lookup } from '#providers/registry.mjs';

import { workKeys } from './batch.mjs';
import {
  DISABLED,
  MAX_LISTED,
  NOT_HERE,
  STOPPED,
  TICK_MS,
  TYPE_DELAY_MS,
  WAKE_DEBOUNCE_MS,
} from './constants.mjs';
import { subscribeEvents } from './controller-events.mjs';
import { soloCoordinator } from './coordinator.mjs';
import { OrchestratorDoctor } from './doctor.mjs';
import { HeadlessDriver } from './headless-driver.mjs';
import { identityOf } from './instances.mjs';
import { LAUNCHER_PATH } from './launch.mjs';
import { nudgeLine } from './messages.mjs';
import { OrchestratorRuntime } from './runtime.mjs';
import { SessionProbe } from './session-probe.mjs';
import { SessionSetup } from './setup.mjs';
import { paneOf, statusOf } from './status.mjs';
import { TmuxDriver } from './tmux-driver.mjs';
import { typeNudge } from './tmux-input.mjs';
import { queueMessage } from './wake-events.mjs';

/** @import { Settings } from '#config/types.d.ts' */

/** @import { Actor,OrchestratorDeps } from './types.d.ts' */

/** Drive the selected provider in tmux or as headless turns. */
export class Orchestrator {
  /** @type {(() => void)[]} */
  #unsubscribers = [];

  /** @type {NodeJS.Timeout | undefined} */
  #timer;

  /** @param {OrchestratorDeps} deps - Controller dependencies */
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
    this.id = identity.id;
    this.coordinator = coordinator;
    this.ctx = ctx;
    this.runtime = runtime;
    this.setup = setup;
    this.tmux = tmux;
    this.tmuxDriver = new TmuxDriver({
      runtime,
      setup,
      tmux,
      relaunch: this.#launch.bind(this),
      sleep: deps.sleep ?? sleep,
      typeDelayMs: deps.typeDelayMs ?? TYPE_DELAY_MS,
      nodePath: deps.nodePath ?? process.execPath,
      launcherPath: deps.launcherPath ?? LAUNCHER_PATH,
    });
    this.headless = new HeadlessDriver({
      runtime,
      setup,
      spawn: deps.spawn,
      wakeDebounceMs: deps.wakeDebounceMs ?? WAKE_DEBOUNCE_MS,
    });
    this.probe = new SessionProbe(runtime, this.headless, tmux, probeAlertMs);
    this.doctor = new OrchestratorDoctor(this.tmuxDriver);
    this.tickMs = deps.tickMs ?? TICK_MS;
  }

  /** Ends the running session or turn. */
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
   */
  async #launch(reason) {
    const previous = await this.probe.check();
    if (previous.state !== 'absent') {
      return;
    }
    const target = await this.runtime.activeSettings();
    if (target.mode === 'headless') {
      await this.headless.launch(target, reason);
    } else {
      await this.tmuxDriver.launch({ reason, resume: true });
    }
  }

  /** One guard pass, run serially with the other session work. */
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

      await runtime.setState('stopped', {
        reason: runtime.manualStop
          ? 'stopped by a human'
          : 'disabled in the settings',
      });

      return;
    }

    const current = await this.probe.check();
    if (current.state === 'unknown') {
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

  /** One guard pass. Public so tests drive it with a manual clock. */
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

  /** Runs a guard pass in the background, logging its failure. */
  async #tickInBackground() {
    try {
      await this.tick();
    } catch (error) {
      this.#tickFailed(error);
    }
  }

  /** Refuses an action off the node that runs the orchestrator. */
  #ensureActive() {
    if (!this.runtime.active) {
      throw unavailable(NOT_HERE);
    }
  }

  /**
   * The orchestrator's settings, refusing an action while it is disabled.
   *
   * @returns {Promise<Settings['orchestrator']>} The settings
   */
  async #enabledSettings() {
    const settings = await this.runtime.orchestratorSettings();
    if (!settings.enabled) {
      throw conflict(DISABLED);
    }

    return settings;
  }

  /** Starts the controller: this node became the leader. */
  async start() {
    if (this.runtime.active) {
      return;
    }

    this.runtime.active = true;
    this.coordinator.join(this.runtime.member());
    await this.runtime.restore();
    this.#unsubscribers = subscribeEvents(this);
    await this.doctor.start();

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
    this.doctor.stop();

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

  /** Read the current controller and watchdog status. */
  status() {
    return statusOf(this);
  }

  /**
   * Starts the session a human asked for, clearing a manual stop.
   *
   * @param {Actor} actor - Who started it
   */
  async startSession(actor) {
    this.#ensureActive();
    await this.#enabledSettings();
    await this.runtime.setManualStop(false);
    this.setup.redetectNext();
    await this.runtime.serial(async () => {
      const current = await this.probe.check();
      if (current.state !== 'absent') {
        return;
      }
      this.runtime.session = null;
      this.tmuxDriver.resetBackoff();
      await this.#launch(`${actor.by} started it`);
    });

    return this.status();
  }

  /**
   * Stops the session by hand; it stays stopped until a human starts it.
   *
   * @param {Actor} actor - Who stopped it
   */
  async stopSession(actor) {
    this.#ensureActive();
    await this.runtime.setManualStop(true);
    await this.runtime.serial(async () => {
      await this.stopCurrent();
      await this.runtime.setState('stopped', {
        reason: `stopped by ${actor.by}`,
      });
    });

    return this.status();
  }

  /**
   * Restarts the session by hand.
   *
   * @param {Actor} actor - Who restarted it
   */
  async restart(actor) {
    const { runtime } = this;
    this.#ensureActive();
    await this.#enabledSettings();
    await this.runtime.setManualStop(false);
    this.setup.redetectNext();
    await this.probe.restart(async () => {
      await this.stopCurrent();
      await runtime.logRestart('manual', actor.by);
      runtime.guard = { ...runtime.guard, lastRestartAt: runtime.clock.now() };

      await this.#launch(`${actor.by} restarted it`);
    });

    return this.status();
  }

  /**
   * Wakes the orchestrator now: with `text`, that line (marked as from this
   * admin); without, the standard nudge for the waiting work, or a heartbeat
   * when nothing waits. Refused while it is disabled or stopped, so a nudge
   * never starts an agent the owner switched off.
   *
   * @param {{ by: string, text?: string }} options - Who nudges, and their text
   * @returns {Promise<{ ok: true }>} Done
   */
  async nudge({ by, text }) {
    this.#ensureActive();
    await this.runtime.serial(async () => {
      await this.#enabledSettings();
      if (this.runtime.manualStop) {
        throw conflict(STOPPED);
      }
      const pending = await this.runtime.gatherPending();
      const line = nudgeLine({ by, text }, pending);
      const reason = text ? 'message' : 'manual';
      if (this.runtime.session?.mode === 'headless') {
        await queueMessage(this.runtime, { line, by, reason });
        this.headless.wake();
      } else {
        await typeNudge(this.tmuxDriver, line);
        this.runtime.guard.lastNudgeAt = this.runtime.clock.now();
        if (!text) {
          for (const key of workKeys(pending, MAX_LISTED)) {
            this.runtime.guard.deliveredAt[key] =
              this.runtime.guard.lastNudgeAt;
          }
        }
        await this.runtime.logNudge({ reason, by });
      }
    });

    return { ok: true };
  }

  /** @param {Parameters<typeof paneOf>[1]} [options] - Terminal view */
  pane(options) {
    this.#ensureActive();
    return paneOf(this, options);
  }
}

/**
 * Creates the orchestrator controller of this node.
 *
 * @param {OrchestratorDeps} deps - What the controller works with
 * @returns {Orchestrator} The controller
 */
export const createOrchestrator = deps => new Orchestrator(deps);
