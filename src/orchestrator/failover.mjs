import { MINUTE_MS } from '#core/constants.mjs';
import { verifiedLogin } from '#providers/login.mjs';

import { ADOPTED, PANE_LINES } from './constants.mjs';
import { initialGuardState } from './guard.mjs';
import { classifyPane, paneSignature } from './pane.mjs';
/** @import { Orchestrator } from './controller.mjs' */
/** @typedef {import('#config/types.d.ts').Settings['orchestrator']} Primary */
/**
 * Keep the selected account with its provider so launch uses the verified login.
 * @param {Orchestrator} controller - Session owner
 * @param {Primary['provider'][]} chain - Preferred order
 * @param {Primary} primary - Configured provider
 */
const readyTargets = async (controller, chain, primary) => {
  const { runtime } = controller;
  const now = runtime.clock.now();
  const providers = await runtime.services.settings.get('providers');
  const accounts = await runtime.services.accounts.list();
  const swarm = await runtime.services.settings.get('swarm');
  /** @type {Map<Primary['provider'],string|null>} */
  const ready = new Map();
  for (const id of chain) {
    if (
      !providers[id].enabled ||
      (runtime.unavailableUntil.get(id) ?? 0) > now
    ) {
      continue;
    }
    let pin = primary.account;
    if (id !== primary.provider) {
      pin = id === runtime.alternate ? runtime.alternateAccount : null;
    }
    const free = await runtime.services.accounts.candidates(id);
    const selected = free.find(a => !pin || a.id === pin);
    if (!selected && (pin || accounts.some(a => a.provider === id))) {
      continue;
    }
    if (id !== primary.provider) {
      const eligible = await eligibleAlternate(controller, {
        id,
        providers,
        selected,
        swarm,
      });
      if (!eligible) {
        continue;
      }
    }
    ready.set(id, selected?.id ?? null);
  }
  const disallowed = prohibited(runtime, providers, swarm, accounts);
  return { ready, disallowed };
};
/**
 * @param {Orchestrator} controller - Session owner
 */
const idle = async ({ runtime, headless, tmux }) => {
  if (
    headless.running ||
    runtime.wakes.length ||
    runtime.lastObservation.busy ||
    runtime.lastObservation.dialog ||
    runtime.clock.now() -
      Math.max(runtime.guard.lastActivityAt, runtime.guard.lastNudgeAt) <
      30000
  ) {
    return false;
  }
  const pending = await runtime.gatherPending();
  if (pending.requests.length) {
    return false;
  }
  if (runtime.session?.mode === 'tmux') {
    const text = await tmux.capture({ lines: PANE_LINES });
    const view = classifyPane(
      text,
      runtime.getProvider(runtime.session.provider).paneHints,
      runtime.clock.now()
    );
    return (
      !view.busy &&
      !view.dialog &&
      paneSignature(text) === runtime.guard.signature
    );
  }
  return true;
};
/**
 * Change sessions only when another configured target can take over.
 * @param {Orchestrator} controller - Session owner
 */
export const routeSession = async controller => {
  const { runtime } = controller;
  const primary = await runtime.primarySettings();
  const current = runtime.alternate ?? primary.provider;
  const { chain, episode, failed } = routingOrder(runtime, primary, current);
  const { ready, disallowed } = await readyTargets(controller, chain, primary);
  const target = ready.keys().next().value;
  const removed =
    !chain.includes(current) ||
    Boolean(runtime.alternate && !ready.has(current) && !episode && !failed);
  if (!removed && !disallowed && (!target || target === current)) {
    return (
      !target &&
      !runtime.session &&
      runtime.moveReason === 'alternate removed or disallowed'
    );
  }
  const wait = await postpone(controller, { removed, disallowed });
  if (wait) {
    return;
  }
  const reason = movementReason(
    ready.has(current),
    failed,
    removed || disallowed
  );
  return move(controller, {
    current,
    target,
    primary,
    reason,
    ready,
  });
};
/**
 * @param {Orchestrator} controller - Session owner
 * @param {{removed:boolean,disallowed:boolean}} change - Policy change
 */
const postpone = async (controller, { removed, disallowed }) => {
  const { runtime } = controller;
  if (runtime.alternate && !disallowed && controller.headless.running) {
    return true;
  }
  if (
    !runtime.alternate ||
    disallowed ||
    runtime.guard.usageLimit ||
    runtime.state === 'failed'
  ) {
    return false;
  }
  if (!removed && runtime.clock.now() < runtime.since + 5 * MINUTE_MS) {
    return true;
  }
  if (!runtime.session) {
    return controller.tmux.hasSession();
  }
  const settled = await idle(controller);
  return !settled || controller.headless.running || runtime.wakes.length > 0;
};
/**
 * @param {Orchestrator} controller - Session owner
 * @param {{primary:Primary,current:string,target:Primary['provider']|undefined,reason:string,ready:Map<Primary["provider"],string|null>}} plan - Selected credential
 */
const move = async (
  controller,
  { current, target, primary, reason, ready }
) => {
  const { runtime } = controller;
  const now = runtime.clock.now();
  runtime.switching = true;
  try {
    await saveWakes(runtime);
    await controller.stopCurrent();
    runtime.alternate = !target || target === primary.provider ? null : target;
    runtime.alternateAccount = runtime.alternate
      ? (ready.get(runtime.alternate) ?? null)
      : null;
    runtime.conversation = null;
    runtime.since = now;
    runtime.moveReason = reason;
    runtime.handoff = `Handoff from ${current} (${reason}). `;
    if (target) {
      runtime.unavailableUntil.delete(target);
    }
    runtime.guard = initialGuardState(now);
    await saveRoute(runtime);
    await runtime.saveGuard();
  } finally {
    runtime.switching = false;
  }
  controller.tmuxDriver.resetBackoff();
  controller.setup.redetectNext();
  await runtime.setState('stopped', { reason });
  await runtime.publishUsageLimit();
  if (!target) {
    await runtime.alert(
      'orchestrator.removed',
      'warn',
      `Stopped ${current}: ${reason}`
    );
    return true;
  }
  await runtime.logRestart(`${runtime.handoff}Moving to ${target}`, 'failover');
  await runtime.alert(
    'orchestrator.moved',
    'warn',
    `Orchestrator moved to ${target} (${current} ${reason})`
  );
};

/** @import {Settings} from '#config/types.d.ts' */
/** @import {Account} from '#services/types.d.ts' */
/** @import {OrchestratorRuntime} from './runtime.mjs' */
/**
 * @param {Orchestrator} controller - Session owner
 * @param {{id:Primary['provider'],selected:Account|undefined,providers:Settings['providers'],swarm:Settings['swarm']}} choice - Exact credential
 */
const eligibleAlternate = async (
  { runtime, setup },
  { id, selected, providers, swarm }
) => {
  if (swarm.allowedProviders && !swarm.allowedProviders.includes(id)) {
    return false;
  }
  const verified = await runtime.services.accounts.verified(
    id,
    selected,
    swarm.verificationHours
  );
  if (!verified) {
    return false;
  }
  const { login, detected } = await setup.detector.status(id, providers, {
    accounts: selected ? [selected] : [],
    home: runtime.ctx.paths.home,
  });
  return detected.installed && verifiedLogin(login, selected, verified);
};
/** @param {OrchestratorRuntime} runtime - Active session */
export const saveRoute = async runtime => {
  await runtime.kvSet(`route:${runtime.nodeId}`, {
    provider: runtime.alternate,
    account: runtime.alternateAccount,
    sessionId: runtime.conversation,
    since: runtime.since,
    dwellStart: runtime.since,
    reason: runtime.moveReason,
    handoff: runtime.handoff,
    unavailable: [...runtime.unavailableUntil],
  });
};
/** @param {OrchestratorRuntime} runtime - Active session */
export const restoreRoute = async runtime => {
  const route = await runtime.kvGet(`route:${runtime.nodeId}`);
  if (route) {
    runtime.alternate = route.provider;
    runtime.alternateAccount = route.account;
    runtime.conversation = route.sessionId;
    runtime.since = route.dwellStart;
    runtime.moveReason = route.reason;
    runtime.handoff = route.handoff;
    runtime.unavailableUntil = new Map(route.unavailable);
  }
  const lines = await runtime.kvGet('wakes');
  runtime.wakes = lines ?? [];
};
/** @param {OrchestratorRuntime} runtime - Active session */
export const saveWakes = async runtime => {
  await runtime.services.kv.set(runtime.kv, 'wakes', runtime.wakes, {
    encrypt: true,
  });
};
/** @param {OrchestratorRuntime} runtime - Active session */
export const queueWakeSave = async runtime => {
  try {
    await saveWakes(runtime);
  } catch (error) {
    runtime.log.error({ err: error }, 'saving wakes');
  }
};

/** @import {TmuxDriver} from './tmux-driver.mjs' */
/**
 * @param {TmuxDriver} driver - Just launched
 * @param {string} provider - Provider name
 * @param {string|null} accountId - Selected account
 */
export const recordPane = async ({ runtime, tmux }, provider, accountId) => {
  const pane = await tmux.paneState();
  runtime.conversation = pane?.identity ?? tmux.session;
  await runtime.kvSet(`pane:${runtime.nodeId}`, {
    provider,
    accountId,
    session: runtime.conversation,
  });
  await saveRoute(runtime);
};
/**
 * @param {TmuxDriver} driver - Recovering session
 * @param {import('./types.d.ts').PaneState} pane - Live pane
 */
export const matchesPane = async ({ runtime, tmux }, pane) => {
  const identity = await runtime.kvGet(`pane:${runtime.nodeId}`);
  const settings = await runtime.orchestratorSettings();
  if (!identity) {
    return false;
  }
  return (
    identity.provider === settings.provider &&
    identity.session === (pane.identity ?? tmux.session) &&
    (!settings.account || settings.account === identity.accountId) &&
    (!runtime.alternate ||
      (runtime.conversation === identity.session &&
        runtime.alternateAccount === identity.accountId))
  );
};
/** @param {TmuxDriver} driver - Session driver
 * @returns {Promise<import('./types.d.ts').Session>} Session
 */
export const adoptPane = async ({ runtime, usage, setup }) => {
  const settings = await runtime.orchestratorSettings();
  const started = await runtime.kvGet(
    `started:${runtime.nodeId}:${settings.provider}`
  );
  const tracked = await usage.adopt(settings.provider);
  const accountId = runtime.alternate ? runtime.alternateAccount : tracked;
  const stale = await setup.staleHooks(settings, started?.hookCommands);
  runtime.log.info('adopted the running orchestrator session');

  return {
    provider: settings.provider,
    model: settings.model,
    mode: 'tmux',
    accountId,
    startedAt: runtime.clock.now(),
    reason: ADOPTED,
    // Without a record of its start the session is not known to have the
    // gate: with the gate on, it is restarted.
    gated: started?.gated === true,
    staleHooks: stale,
  };
};

/**
 * @param {OrchestratorRuntime} runtime - Active session
 * @param {Primary} primary - Configured provider
 * @param {string} current - Current provider
 */
const routingOrder = (runtime, primary, current) => {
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
    if (!runtime.unavailableUntil.has(current)) {
      runtime.unavailableUntil.set(current, until);
    }
  }
  return { chain, episode, failed };
};
/**
 * @param {OrchestratorRuntime} runtime - Active session
 * @param {Primary} primary - Configured provider
 */
export const activeSettings = (runtime, primary) =>
  runtime.alternate
    ? {
        ...primary,
        provider: runtime.alternate,
        model: null,
        account: runtime.alternateAccount,
      }
    : primary;

/**
 * @param {boolean} ready - Current provider available
 * @param {boolean} failed - Failed session
 * @param {boolean} removed - Policy change
 */
const movementReason = (ready, failed, removed) => {
  if (removed) {
    return 'alternate removed or disallowed';
  }
  if (failed) {
    return 'session failed';
  }
  return ready ? 'preferred provider available' : 'at limit or unavailable';
};

/**
 * Only a policy or credential revocation overrides a busy session.
 * @param {OrchestratorRuntime} runtime - Active session
 * @param {Settings['providers']} providers - Enabled providers
 * @param {Settings['swarm']} swarm - Global restrictions
 * @param {Account[]} accounts - Configured credentials
 */
const prohibited = (runtime, providers, swarm, accounts) => {
  const id = runtime.alternate;
  if (!id) {
    return false;
  }
  if (
    !providers[id].enabled ||
    swarm.allowedProviders?.includes(id) === false
  ) {
    return true;
  }
  return Boolean(
    runtime.alternateAccount &&
    !accounts.some(
      a => a.id === runtime.alternateAccount && a.enabled && a.provider === id
    )
  );
};
