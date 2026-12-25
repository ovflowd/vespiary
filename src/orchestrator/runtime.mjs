import { conflict, unavailable } from '#core/errors.mjs';

import { activeTarget, fallbackRefusal, mayWork } from './provider-route.mjs';
import { recordEntries } from './record-entries.mjs';
import { SessionUsage } from './session-usage.mjs';
import { SignInWatch } from './sign-in.mjs';

/** @import { Settings } from '#config/types.d.ts' */
/** @import { ObservedWindow, ProviderAdapter, UsageEntry } from '#providers/types.d.ts' */
/** @import { Session, UsageToday } from './types.d.ts' */

/**
 * The state the controller and its tmux and headless drivers share, and the
 * small operations on it. One instance per controller; the drivers get it
 * explicitly.
 */
export class OrchestratorRuntime extends SessionUsage {
  signIn = new SignInWatch(this);

  /**
   * Keep the running target through turns and guard restarts.
   * @returns {Promise<Settings['orchestrator']>} Active settings
   */
  async activeSettings() {
    const settings = await this.orchestratorSettings();
    return activeTarget(this, settings);
  }

  /**
   * Whether work may go to the session now: this node leads, and a fallback
   * provider still has its access.
   *
   * @param {string} action - What is about to happen, for the log
   * @returns {Promise<boolean>} True when it may
   */
  async maySend(action) {
    const leading = await this.stillLeader(action);

    return leading && mayWork(this);
  }

  /**
   * Refuses to start a session off the leading node, or on a fallback that lost
   * its access.
   *
   * @returns {Promise<void>}
   */
  async ensureMayStart() {
    const leading = await this.stillLeader('starting the orchestrator session');
    if (!leading) {
      throw unavailable('this node no longer leads the cluster');
    }
    const refusal = await fallbackRefusal(this);
    if (refusal) {
      throw conflict(`the fallback cannot start: ${refusal}`);
    }
  }

  /**
   * Records the orchestrator's token usage.
   *
   * @param {UsageEntry[]} entries - The usage
   * @param
   * {{ provider: string, accountId: string | null, model: string | null, effort?: Session['effort'] }}
   * source - Where it ran; `model` applies when an entry has none
   * @returns {Promise<void>}
   */
  async recordUsage(entries, source) {
    // Retrying a partial batch would count earlier rows twice.
    return this.services.kv.transaction(async () => {
      const recorded = await recordEntries(this, entries, source);
      await this.services.usage.noteDefaultRun(source, recorded);
      await this.#countToday(recorded);
    });
  }

  /**
   * Adds usage to this orchestrator's tally of the day (UTC), which its status
   * shows: the usage table has no column that tells orchestrators apart.
   *
   * @param {UsageEntry[]} entries - The usage
   * @returns {Promise<void>}
   */
  async #countToday(entries) {
    if (entries.length === 0) {
      return;
    }

    const day = new Date(this.clock.now()).toISOString().slice(0, 10);
    const saved = await this.kvGet('usageToday');
    /** @type {UsageToday} */
    const tally =
      saved?.day === day
        ? saved
        : { day, inputTokens: 0, outputTokens: 0, costUsd: 0 };
    for (const entry of entries) {
      tally.inputTokens += entry.inputTokens ?? 0;
      tally.outputTokens += entry.outputTokens ?? 0;
      tally.costUsd += entry.costUsd ?? 0;
    }

    await this.kvSet('usageToday', tally);
  }

  /**
   * Records what a headless turn spent and the usage windows it reported.
   *
   * @param {UsageEntry[]} entries - The usage
   * @param {ObservedWindow[]} windows - The usage windows
   * @param
   * {{ adapter: ProviderAdapter, accountId: string | null, model: string | null, effort?: Session['effort'] }}
   * source - Where it ran; `model` applies when an entry has none
   * @returns {Promise<void>}
   */
  async recordTurn(entries, windows, { adapter, ...ran }) {
    await this.recordUsage(entries, { provider: adapter.id, ...ran });
    const { accountId } = ran;
    await this.recordWindows(windows, { adapter, accountId });
  }
}
