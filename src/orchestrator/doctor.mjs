import { conflict, unavailable } from '#core/errors.mjs';
import { createKeyedLocks, every } from '#core/schedule.mjs';

import { diagnose } from './classifier.mjs';
import { NOT_HERE } from './constants.mjs';
import { assess, emptyMemory, reserve } from './doctor-policy.mjs';
import { fallback, recover } from './doctor-recovery.mjs';

/** @import { TmuxDriver } from './tmux-driver.mjs' */
/** @import { Memory, Action } from './doctor-policy.mjs' */
/** @import { Snapshot } from './classifier.mjs' */

const PERIOD = 30_000;

/**
 * @param {Memory} memory - Doctor journal
 */
const summary = ({ history, lastAction, paused }) => {
  const latest = history.at(-1);
  return latest ? { ...latest, lastAction, paused } : null;
};

/**
 * @param {{plan:ReturnType<typeof assess>,memory:Memory,action:Action['action']|null,lastToolAt:number}} result - Observed state
 * @param {boolean} applied - Whether a remedy was attempted
 */
const report = ({ plan, action, memory, lastToolAt }, applied) => ({
  ...plan.sample,
  action,
  lastToolAt,
  waiting: plan.waiting,
  history: memory.history,
  captures: memory.captures,
  lastAction: memory.lastAction,
  paused: memory.paused,
  applied,
});

/** A separate observer. Only the remedies share the controller's writer lock. */
export class OrchestratorDoctor {
  #memory = emptyMemory();
  #lock = createKeyedLocks();
  /** @type {NodeJS.Timeout|undefined} */
  #timer;
  #next = 0;
  #delay = PERIOD;

  /** @param {TmuxDriver} driver - Session operations */
  constructor(driver) {
    this.driver = driver;
    this.runtime = driver.runtime;
  }

  /** The public status excludes the terminal contents. */
  get status() {
    return summary(this.#memory);
  }

  /** Restore even a latched cap on leader handover. */
  async start() {
    const saved = await this.runtime.kvGet('doctor');
    this.#memory = saved ?? emptyMemory();
    this.#next = 0;
    this.#delay = PERIOD;
    this.#timer = every(
      PERIOD,
      () => this.#poll(),
      err => this.runtime.log.error({ err }, 'orchestrator doctor failed')
    );
  }

  /** Stop scheduling when the fleet loses leadership. */
  stop() {
    clearInterval(this.#timer);
  }

  /** Back off to two minutes only when nothing is waiting. */
  async #poll() {
    const now = this.runtime.clock.now();
    if (now < this.#next) {
      return;
    }
    const settings = await this.runtime.activeSettings();
    if (
      !settings.enabled ||
      settings.mode !== 'tmux' ||
      this.runtime.manualStop
    ) {
      return;
    }
    const result = await this.run({ fix: true });
    const healthy = !result.stuck && !result.waiting && !result.action;
    this.#delay = healthy ? Math.min(this.#delay * 2, 4 * PERIOD) : PERIOD;
    this.#next = now + this.#delay;
  }

  /**
   * @param {{fix?:boolean,retry?:boolean,actor?:string}} [options] - Manual or periodic check
   */
  run({ fix = false, retry = false, actor = 'doctor' } = {}) {
    return this.#lock.run('pass', async () => {
      const { runtime } = this;
      const settings = await runtime.activeSettings();
      if (!settings.enabled || runtime.manualStop || settings.mode !== 'tmux') {
        throw conflict('doctor requires an enabled tmux orchestrator');
      }
      const pane = await diagnose(this.driver, settings.provider);
      if (fix) {
        await this.#ensureLeader();
      }
      const check = await this.#propose(pane, !fix, retry);
      if (!fix) {
        return report(check, false);
      }
      if (!check.action) {
        await this.#save(check.memory);
        return report(check, false);
      }
      return runtime.serial(async () => {
        await this.#ensureLeader();
        const active = await runtime.activeSettings();
        if (runtime.manualStop || !active.enabled || active.mode !== 'tmux') {
          throw conflict('session stopped');
        }
        const fresh = await diagnose(this.driver, active.provider);
        // Rebuild receipts and check the API again after waiting for the
        // controller. A draft, reply or new tool call can cancel recovery.
        const current = await this.#propose(fresh, false, retry);
        if (current.action !== check.action || fresh.state !== pane.state) {
          if (!current.action) {
            await this.#save(current.memory);
          }
          return report(current, false);
        }
        await this.#save(current.memory);
        const { action } = current;
        if (action) {
          await this.#attempt({ ...current, action }, actor);
        }
        return report(current, true);
      });
    });
  }

  /** Refuse writes after a lease change. */
  async #ensureLeader() {
    const leading = await this.runtime.stillLeader('orchestrator doctor');
    if (!leading) {
      throw unavailable(NOT_HERE);
    }
  }

  /** @param {Memory} memory - Observations and attempt reservations */
  async #save(memory) {
    await this.#ensureLeader();
    await this.runtime.services.kv.set(this.runtime.kv, 'doctor', memory, {
      encrypt: true,
    });
    this.#memory = memory;
  }

  /**
   * @param {Snapshot} pane - Fresh capture
   * @param {boolean} preview - Only read existing claims
   * @param {boolean} retry - Reset a paused episode
   */
  async #propose(pane, preview, retry) {
    const { runtime } = this;
    const settings = await runtime.activeSettings();
    const memory = structuredClone(this.#memory);
    const pending = await runtime.gatherPending(preview);
    const lastToolAt = await runtime.kvGet('lastToolAt');
    const now = runtime.clock.now();
    const plan = assess(memory, {
      pane,
      guard: runtime.guard,
      pending,
      settings: settings.guard,
      now,
      lastToolAt: lastToolAt ?? 0,
      retry: retry && memory.paused,
    });
    let alternate = null;
    if (plan.remedy === 'failover' && !memory.paused) {
      const account = runtime.session?.accountId;
      if (account && !memory.blocked.includes(account)) {
        memory.blocked.push(account);
      }
      alternate = await fallback(this.driver, settings, memory.blocked);
    }
    if (plan.remedy === 'failover' && !alternate) {
      plan.remedy = 'alert';
    }
    const action = reserve(memory, plan.remedy, now);
    return {
      plan,
      pane,
      memory,
      action,
      lastToolAt: lastToolAt ?? 0,
      target: alternate ?? settings,
    };
  }

  /**
   * Audit a reserved remedy even if the provider fails during recovery.
   * @param {Parameters<typeof recover>[1]} request - Reserved action
   * @param {string} actor - Initiator
   */
  async #attempt(request, actor) {
    const { runtime, driver } = this;
    const { memory, action, pane, plan } = request;
    const settings = await runtime.activeSettings();
    await this.#ensureLeader();
    const at = runtime.clock.now();
    let outcome = 'failed';
    try {
      outcome = await recover(driver, request);
    } catch (err) {
      runtime.log.error({ err, action }, 'orchestrator recovery failed');
    } finally {
      const after = await diagnose(
        driver,
        runtime.session?.provider ?? settings.provider
      );
      if (outcome === 'started') {
        memory.wakes = {};
        memory.waiting = {};
      }
      memory.lastAction = {
        at,
        action,
        before: pane.hash,
        after: after.hash,
        outcome,
      };
      await runtime.services.audit.record({
        actor,
        via: 'daemon',
        action: 'orchestrator.doctor',
        target: runtime.id,
        data: {
          ...memory.lastAction,
          orchestrator: runtime.id,
          state: pane.state,
          stuck: plan.sample.stuck,
        },
      });
      await this.#save(memory);
    }
  }
}
