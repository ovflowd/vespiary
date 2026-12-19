import { MINUTE_MS } from '#core/constants.mjs';

import { initialGuardState } from './guard.mjs';
/** @import { Orchestrator } from './controller.mjs' */
/** @typedef {import('#config/types.d.ts').Settings['orchestrator']} Primary */
/**
 * Only use a node login on another provider when explicitly selected.
 * @param {Orchestrator} controller - Session owner
 * @param {Primary['provider'][]} chain - Preferred order
 * @param {Primary} primary - Configured provider
 */
const readyTargets = async (controller, chain, primary) => {
  const { runtime } = controller;
  const now = runtime.clock.now();
  const providers = await runtime.services.settings.get('providers');
  const accounts = await runtime.services.accounts.list();
  /** @type {(typeof primary.provider)[]} */ const ready = [];
  for (const id of chain) {
    if (
      !providers[id].enabled ||
      (controller.unavailableUntil.get(id) ?? 0) > now
    ) {
      continue;
    }
    const pin = id === primary.provider ? primary.account : null;
    if (pin || accounts.some(a => a.provider === id)) {
      const candidates = await runtime.services.accounts.candidates(id);
      if (!candidates.some(a => !pin || a.id === pin)) {
        continue;
      }
    } else if (id !== primary.provider && !primary.fallbacks) {
      continue;
    } else if (
      id === 'grok' &&
      id !== primary.provider &&
      providers.grok.via !== 'opencode'
    ) {
      continue;
    }
    ready.push(id);
  }
  return ready;
};
/**
 * Change sessions only when another configured target can take over.
 * @param {Orchestrator} controller - Session owner
 */
export const routeSession = async controller => {
  const { runtime } = controller;
  const primary = await runtime.primarySettings();
  const current = runtime.alternate ?? primary.provider;
  const now = runtime.clock.now();
  const episode = runtime.guard.usageLimit;
  const failed = runtime.state === 'failed';
  const chain = [
    ...new Set([
      primary.provider,
      ...(primary.fallbacks ?? /** @type {const} */ ([
        'claude',
        'grok',
        'codex',
      ])),
    ]),
  ];
  if (episode || failed) {
    const until = episode?.resetsAt ?? now + 5 * MINUTE_MS;
    if (!controller.unavailableUntil.has(current)) {
      controller.unavailableUntil.set(current, until);
    }
  }
  const ready = await readyTargets(controller, chain, primary);
  const target = ready[0];
  if (
    !target ||
    target === current ||
    (ready.includes(current) && now < controller.dwellUntil)
  ) {
    return;
  }
  let reason = ready.includes(current)
    ? 'preferred provider available'
    : 'at limit or unavailable';
  if (failed) {
    reason = 'session failed';
  }
  await controller.stopCurrent();
  controller.unavailableUntil.delete(target);
  runtime.alternate = target === primary.provider ? null : target;
  runtime.handoff = `Handoff from ${current} (${reason}). `;
  controller.dwellUntil = now + 5 * MINUTE_MS;
  runtime.guard = initialGuardState(now);
  controller.tmuxDriver.resetBackoff();
  controller.setup.redetectNext();
  await runtime.setState('stopped', { reason });
  await runtime.publishUsageLimit();
  await runtime.logRestart(`${runtime.handoff}Moving to ${target}`, 'failover');
  await runtime.alert(
    'orchestrator.moved',
    'warn',
    `Orchestrator moved to ${target} (${current} ${reason})`
  );
};
