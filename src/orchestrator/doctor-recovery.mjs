import { providerId } from '#config/fields.mjs';

import { diagnose } from './classifier.mjs';
import { detectProvider } from './detect.mjs';
import { loginStamp } from './login-stamp.mjs';
import { sendWake } from './wake.mjs';

/** @import { Settings } from '#config/types.d.ts' */
/** @import { TmuxDriver } from './tmux-driver.mjs' */
/** @import { Action, Memory } from './doctor-policy.mjs' */
/** @import { Snapshot } from './classifier.mjs' */
/** @typedef {Settings['orchestrator']} Target */
/** @typedef {ReturnType<typeof import('./doctor-policy.mjs').assess>} Plan */

/**
 * Respect a pinned account unless the owner explicitly lists alternatives.
 * Reuse the scheduler's cooldown, weight and headroom ranking.
 * @param {TmuxDriver} driver - Session
 * @param {Target} settings - Active settings
 * @param {string[]} blocked - Avoid bouncing back to a known blocked login
 * @returns {Promise<Target|null>} An installed, signed-in fallback
 */
export const fallback = async ({ runtime, setup }, settings, blocked) => {
  const { accounts } = runtime.services;
  const configured = await runtime.orchestratorSettings();
  const allowed = configured.failoverAccounts;
  if (!allowed && configured.account) {
    return null;
  }
  const enabled = await accounts.list({ enabled: true });
  const providers = new Set(
    enabled
      .filter(a => allowed?.includes(a.id) ?? a.provider === settings.provider)
      .map(a => a.provider)
  );
  const choices = [];
  for (const provider of providers) {
    const ranked = await accounts.candidates(provider);
    choices.push(...ranked);
  }
  for (const account of choices.toSorted((a, b) => b.weight - a.weight)) {
    if (
      blocked.includes(account.id) ||
      (allowed && !allowed.includes(account.id))
    ) {
      continue;
    }
    const provider = providerId.parse(account.provider);
    const target = { ...settings, account: account.id, provider };
    if (provider !== settings.provider) {
      target.model = null;
      target.effort = undefined;
    }
    const adapter = runtime.getProvider(provider);
    const stamp = await loginStamp(runtime.ctx.paths.home, adapter, account);
    if (stamp === null) {
      continue;
    }
    const all = await runtime.services.settings.getAll();
    try {
      await detectProvider({
        adapter,
        all: { ...all, orchestrator: target },
        mode: 'tmux',
        detector: setup.detector,
        redetect: false,
      });
      return target;
    } catch (error) {
      runtime.log.warn(
        { err: error, provider },
        'doctor skipped unavailable fallback'
      );
    }
  }
  return null;
};

/**
 * @param {TmuxDriver} driver - Session
 * @param {Target} target - Launch settings
 * @param {Plan} plan - Latest observation
 * @param {boolean} failover - Switch account
 */
const restart = async (driver, target, plan, failover) => {
  const { runtime, tmux } = driver;
  const reason = plan.sample.stuck ?? plan.sample.state;
  const probe = await tmux.probe();
  if (
    probe.state === 'unknown' ||
    (probe.state === 'present' && plan.sample.state === 'tmux-missing')
  ) {
    return 'probe unknown';
  }
  const leading = await runtime.stillLeader('doctor restart');
  if (!leading || runtime.manualStop) {
    return 'skipped';
  }
  if (probe.state === 'present') {
    await tmux.killSession();
    const stopped = await tmux.probe();
    if (stopped.state !== 'absent') {
      return 'stop unconfirmed';
    }
  }
  driver.usage.clear();
  runtime.session = null;
  if (failover) {
    runtime.guard.usageLimit = null;
    await runtime.publishUsageLimit();
  }
  runtime.guard.lastRestartAt = runtime.clock.now();
  await runtime.logRestart(reason, 'doctor');
  await driver.launch({ reason, resume: !failover, target });
  await runtime.saveGuard();
  return 'started';
};

/**
 * @param {TmuxDriver} driver - Session
 * @param {Recovery} request - Decision before the final safety check
 */
const changeSession = async (driver, { action, pane, plan, target }) => {
  const { runtime, tmux } = driver;
  const current = await runtime.activeSettings();
  if (action !== 'continue') {
    await driver.usage.collect();
  }
  const fresh = await diagnose(driver, current.provider);
  if (
    fresh.state !== pane.state ||
    (fresh.hash !== pane.hash && action === 'continue')
  ) {
    return 'changed';
  }
  const leading = await runtime.stillLeader('doctor recovery');
  if (!leading || runtime.manualStop || !current.enabled) {
    return 'skipped';
  }
  if (action === 'continue') {
    if (!fresh.safe) {
      return 'changed';
    }
    await tmux.sendKeys('Enter');
    return 'continued';
  }
  if (plan.sample.stuck === 'unresponsive') {
    const last = await runtime.kvGet('lastToolAt');
    if (
      last &&
      runtime.clock.now() - last < current.guard.nudgeAfterIdleSec * 2000
    ) {
      return 'responsive';
    }
  }
  return restart(driver, target, plan, action === 'failover');
};

/** @typedef {{action:Action['action'],pane:Snapshot,plan:Plan,memory:Memory,target:Target}} Recovery */

/**
 * @param {TmuxDriver} driver - Session
 * @param {Recovery} request - Reserved attempt
 */
export const recover = async (
  driver,
  { action, pane, plan, memory, target }
) => {
  const { runtime } = driver;
  const label = `Orchestrator ${runtime.id} stuck: ${plan.sample.stuck ?? pane.state}.`;
  if (action === 'notify-cap') {
    const recent = memory.history
      .slice(-3)
      .map((s, i) => `${s.at} ${s.state} ${s.hash} ${memory.captures[i]}`)
      .join(', ');
    await runtime.alert(
      'orchestrator.doctor.cap',
      'error',
      `${label} Recovery paused. Retry recovery in the dashboard. Last captures: ${recent}`
    );
    return 'paused';
  }
  if (
    action === 'alert' ||
    (action === 'failover' && pane.state === 'login/setup')
  ) {
    await runtime.alert(
      'orchestrator.doctor',
      'error',
      `${label} ${pane.detail}`.trim()
    );
    if (action === 'alert') {
      return 'alerted';
    }
  }
  if (action === 'wake' || action === 'resend') {
    if (plan.batch?.type !== 'nudge') {
      return 'skipped';
    }
    if (action === 'resend') {
      runtime.guard.submission = {
        since: memory.since,
        attempted: true,
        alerted: true,
      };
    }
    const sent = await sendWake(driver, plan.batch, plan.planned);
    await runtime.saveGuard();
    return sent ? 'submitted' : 'unconfirmed';
  }
  return changeSession(driver, { action, pane, plan, memory, target });
};
