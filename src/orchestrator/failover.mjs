import { PROVIDER_IDS } from '#config/constants.mjs';
import { MINUTE_MS } from '#core/constants.mjs';

import { ADOPTED, PANE_LINES } from './constants.mjs';
import { holdsWakes, initialGuardState } from './guard.mjs';
import { resumableSession } from './headless.mjs';
import { saveRoute, recoverPane } from './pane-identity.mjs';
import { classifyPane, paneSignature } from './pane.mjs';

export { saveRoute };

/** @import { Orchestrator } from './controller.mjs' */
/** @typedef {import('#config/types.d.ts').Settings['orchestrator']} Primary */
/**
 * @param {OrchestratorRuntime} runtime - Active session
 * @param {Primary} primary - Configured provider
 */
const recoveringProvider = (runtime, primary) => {
  const episode = runtime.guard.usageLimit;
  if (!episode) {
    return primary.provider;
  }
  if (holdsWakes(episode, runtime.clock.now())) {
    return null;
  }
  return runtime.alternate ?? primary.provider;
};

/**
 * Match preparation's preference for the account that owns the conversation.
 * @param {OrchestratorRuntime} runtime - Active session
 * @param {Primary} primary - Configured provider
 * @param {string} id - Candidate provider
 * @param {string|null} pin - Required credential
 */
const sessionAccount = async (runtime, primary, id, pin) => {
  const free = await runtime.services.accounts.candidates(id);
  if (pin) {
    return free.find(a => a.id === pin);
  }
  if (free.length < 2 || id !== (runtime.alternate ?? primary.provider)) {
    return free[0];
  }
  let saved;
  if (primary.mode === 'headless') {
    saved = await resumableSession(runtime, id);
  } else {
    saved = await runtime.kvGet(`started:${runtime.nodeId}:${id}`);
  }
  return free.find(a => a.id === saved?.accountId) ?? free[0];
};

/**
 * Keep the selected account with its provider so launch uses the verified login.
 * @param {Orchestrator} controller - Session owner
 * @param {Primary['provider'][]} chain - Preferred order
 * @param {Primary} primary - Configured provider
 */
const readyTargets = async (controller, chain, primary) => {
  const { runtime } = controller;
  const now = runtime.clock.now();
  const recovering = recoveringProvider(runtime, primary);
  const providers = await runtime.services.settings.get('providers');
  const accounts = await runtime.services.accounts.list();
  const swarm = await runtime.services.settings.get('swarm');
  /** @type {Map<Primary['provider'],string|null>} */
  const ready = new Map();
  for (const id of chain) {
    if (
      !providers[id].enabled ||
      swarm.allowedProviders?.includes(id) === false ||
      (runtime.unavailableUntil.get(id) ?? 0) > now
    ) {
      continue;
    }
    let pin = primary.account;
    if (id !== primary.provider) {
      pin = id === runtime.alternate ? runtime.alternateAccount : null;
    }
    const selected = await sessionAccount(runtime, primary, id, pin);
    if (!selected && (pin || accounts.some(a => a.provider === id))) {
      continue;
    }
    const eligible = await controller.setup.verifiedAccount(id, selected, {
      providers,
      swarm,
      recover: id === recovering,
    });
    if (!eligible) {
      continue;
    }
    ready.set(id, selected?.id ?? null);
  }
  const disallowed = prohibited(runtime, providers, swarm, accounts);
  return { ready, disallowed };
};

/** @param {OrchestratorRuntime} runtime - Active session */
const settlingAlternate = runtime =>
  Boolean(
    runtime.alternate && !runtime.guard.usageLimit && runtime.state !== 'failed'
  );

/**
 * @param {Orchestrator} controller - Session owner
 * @param {boolean} settling - Require a quiet interval before leaving an alternate
 */
const idle = async ({ runtime, tmux }, settling) => {
  if (settling) {
    if (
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
  }
  if (runtime.session?.mode === 'tmux') {
    if (runtime.clock.now() - (runtime.guard.lastInputAt ?? 0) < 30000) {
      return false;
    }
    const live = await tmux.hasSession();
    if (!live) {
      return true;
    }
    const text = await tmux.capture({ lines: PANE_LINES });
    const view = classifyPane(
      text,
      runtime.getProvider(runtime.session.provider).paneHints,
      runtime.clock.now()
    );
    return (
      !view.busy &&
      !view.dialog &&
      (!settling || paneSignature(text) === runtime.guard.signature)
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
  if (primary.mode === 'tmux') {
    const recovered = await recoverPane(controller);
    if (recovered !== undefined) {
      return recovered;
    }
  }
  const current = runtime.alternate ?? primary.provider;
  const { chain, episode, failed } = routingOrder(runtime, primary, current);
  const { ready, disallowed } = await readyTargets(controller, chain, primary);
  const target = ready.keys().next().value;
  const removed =
    !chain.includes(current) ||
    Boolean(runtime.alternate && !ready.has(current) && !episode && !failed);
  if (!removed && !disallowed && (!target || target === current)) {
    return !target && blockLaunch(runtime, current);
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
    disallowed,
  });
};
/**
 * @param {Orchestrator} controller - Session owner
 * @param {{removed:boolean,disallowed:boolean}} change - Policy change
 */
const postpone = async (controller, { removed, disallowed }) => {
  const { runtime } = controller;
  if (disallowed) {
    return false;
  }
  const settling = settlingAlternate(runtime);
  if (
    settling &&
    !removed &&
    runtime.clock.now() < runtime.since + 5 * MINUTE_MS
  ) {
    return true;
  }
  if (!runtime.session) {
    return settling && controller.tmux.hasSession();
  }
  const settled = await idle(controller, settling);
  return !settled || (settling && runtime.wakes.length > 0);
};
/**
 * @param {Orchestrator} controller - Session owner
 * @param {{primary:Primary,current:string,disallowed:boolean,target:Primary['provider']|undefined,reason:string,ready:Map<Primary["provider"],string|null>}} plan - Selected credential
 */
const move = async (
  controller,
  { current, target, primary, reason, ready, disallowed }
) => {
  // A wake can start during the last asynchronous readiness check.
  if (!disallowed && controller.headless.running) {
    return;
  }
  const { runtime } = controller;
  const now = runtime.clock.now();
  runtime.switching = true;
  try {
    await saveWakes(runtime);
    const stopped = await controller.stopCurrent(
      disallowed
        ? undefined
        : () => idle(controller, settlingAlternate(runtime))
    );
    if (!stopped) {
      return;
    }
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
  const mismatch = await runtime.kvGet('identityMismatch');
  runtime.identityMismatch = Boolean(mismatch);
  if (runtime.identityMismatch) {
    await runtime.setState('identity mismatch');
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
  const id =
    runtime.alternate ??
    PROVIDER_IDS.find(name => name === runtime.session?.provider);
  const accountId = runtime.session?.accountId ?? runtime.alternateAccount;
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
    accountId &&
    !accounts.some(a => a.id === accountId && a.enabled && a.provider === id)
  );
};

/**
 * @param {OrchestratorRuntime} runtime - Active session
 * @param {string} current - Requested provider
 */
const blockLaunch = (runtime, current) =>
  !runtime.session &&
  (runtime.moveReason === 'alternate removed or disallowed' ||
    current === 'grok' ||
    runtime.getProvider(current).experimental);
