import { unavailable } from '#core/errors.mjs';
import { commandsOf } from '#security/deployed-hooks.mjs';

import { ADOPTED } from './constants.mjs';
import { initialGuardState } from './guard.mjs';
import { launchTarget } from './instances.mjs';
import {
  buildInteractiveInvocation,
  startTmuxSession,
} from './tmux-launch.mjs';
import { TranscriptUsage } from './transcript-usage.mjs';

/** @import { OrchestratorRuntime } from './runtime.mjs' */
/** @import { SessionSetup } from './setup.mjs' */
/** @import { Prepared, Session, Tmux } from './types.d.ts' */

/** Launch and adoption share the persisted target and account history. */
export class TmuxSession {
  exitText = '';

  /** @type {string | null} */
  exitProvider = null;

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
    await runtime.kvSet('activeProvider', adapter.id);
    runtime.launches += 1;
    runtime.guard = {
      ...initialGuardState(runtime.clock.now()),
      lastRestartAt: runtime.guard.lastRestartAt,
      alerts: runtime.guard.alerts,
      recoveredKeys: runtime.guard.recoveredKeys,
      // A new session on a limited account is limited too; busy or spending
      // tokens ends the pause, with one restored alert.
      usageLimit: runtime.guard.usageLimit,
    };
    runtime.lastError = null;
    this.exitText = '';
    this.exitProvider = null;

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
   * @param {{ reason: string, resume: boolean, target?: import('#config/types.d.ts').Settings['orchestrator'] }} options - Why, and whether to
   * continue the last conversation
   * @returns {Promise<void>}
   */
  async launch({ reason, resume, target }) {
    const { runtime } = this;
    const leading = await runtime.stillLeader(
      'starting the orchestrator session'
    );
    if (!leading) {
      throw unavailable('this node no longer leads the cluster');
    }

    const active = await runtime.activeSettings();
    const current = target ?? active;
    const started = await runtime.kvGet(this.#startedKey(current.provider));
    const prepared = await this.setup.prepare('tmux', {
      preferAccount: started?.accountId,
      target,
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
  async adopt() {
    const { runtime } = this;
    const configured = await runtime.orchestratorSettings();
    const provider = await runtime.kvGet('activeProvider');
    const settings = {
      ...configured,
      provider: provider ?? configured.provider,
    };
    const started = await runtime.kvGet(this.#startedKey(settings.provider));
    const accountId = await this.usage.adopt(settings.provider);
    const stale = await this.setup.staleHooks(settings, started?.hookCommands);
    runtime.log.info('adopted the running orchestrator session');

    return {
      ...(started?.target ?? launchTarget(settings)),
      mode: 'tmux',
      accountId: accountId ?? started?.accountId ?? null,
      startedAt: runtime.clock.now(),
      reason: ADOPTED,
      // Without a record of its start the session is not known to have the
      // gate: with the gate on, it is restarted.
      gated: started?.gated === true,
      staleHooks: stale,
    };
  }
}
