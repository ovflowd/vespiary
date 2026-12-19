import { PROVIDER_IDS } from '#config/constants.mjs';

/** @import {OrchestratorRuntime} from './runtime.mjs' */
/** @import {Orchestrator} from './controller.mjs' */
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
/** @import {TmuxDriver} from './tmux-driver.mjs' */
/**
 * @param {TmuxDriver} driver - Just launched
 * @param {string} provider - Provider name
 * @param {string|null} accountId - Selected account
 */
export const recordPane = async ({ runtime, tmux }, provider, accountId) => {
  const pane = await tmux.paneState();
  runtime.conversation = pane?.identity ?? null;
  await runtime.kvSet(`pane:${runtime.nodeId}`, {
    provider,
    command: pane?.command?.split('/').at(-1),
    accountId,
    session: runtime.conversation,
  });
  await saveRoute(runtime);
};
/**
 * @param {OrchestratorRuntime} runtime - Restored route
 * @param {{session:string,accountId:string|null,provider:string}} recorded - Saved identity
 * @param {{session?:string,accountId:string|null,provider:string}} expected - Live pane and configured account
 */
const matchesRecorded = (runtime, recorded, expected) =>
  Boolean(expected.session) &&
  (!runtime.session || runtime.session.provider === recorded?.provider) &&
  recorded?.provider === expected.provider &&
  recorded.session === expected.session &&
  recorded.accountId === expected.accountId &&
  (!runtime.alternate ||
    (runtime.conversation === recorded.session &&
      runtime.alternateAccount === recorded.accountId));

/**
 * tmux can report the Node launcher instead of its provider child.
 * @param {string|undefined} executable - Live executable
 * @param {string|undefined} recorded - Executable at launch
 * @param {string} provider - Selected provider
 */
const matchesCommand = (executable, recorded, provider) => {
  const command = executable?.split('/').at(-1);
  return (
    Boolean(command) &&
    (PROVIDER_IDS.some(id => id === command)
      ? command === provider
      : command === recorded)
  );
};

/**
 * @param {TmuxDriver} driver - Recovering session
 * @param {import('./types.d.ts').PaneState} [pane] - Guard snapshot, omitted for input
 * @returns {Promise<string | false | null>} Identity, false on conflict, null if unavailable
 */
const matchesPane = async ({ runtime, tmux }, pane) => {
  const identity = await runtime.kvGet(`pane:${runtime.nodeId}`);
  const settings = await runtime.orchestratorSettings();
  const started = await runtime.kvGet(
    `started:${runtime.nodeId}:${settings.provider}`
  );
  const accountId = started?.accountId ?? null;
  if (settings.account && settings.account !== accountId) {
    return false;
  }
  /** @type {import('./types.d.ts').PaneState | null | undefined} */
  let live = pane;
  if (!live) {
    live = await tmux.paneState();
  }
  if (!live || live.dead) {
    return null;
  }
  // The primary route also records a process, even without a pane record.
  if (runtime.conversation && runtime.conversation !== live.identity) {
    return false;
  }

  if (runtime.session && !identity) {
    return false;
  }
  if (identity !== undefined) {
    const matches =
      matchesCommand(live.command, identity.command, settings.provider) &&
      matchesRecorded(runtime, identity, {
        session: live.identity,
        provider: settings.provider,
        accountId,
      });
    return matches ? identity.session : false;
  }
  return adoptLegacy({ runtime, tmux }, live, settings.provider, accountId);
};

/**
 * @param {Pick<TmuxDriver, 'runtime'|'tmux'>} driver - Session driver
 * @param {import('./types.d.ts').PaneState} live - Legacy pane
 * @param {string} provider - Configured provider
 * @param {string|null} accountId - Configured account
 */
const adoptLegacy = async ({ runtime, tmux }, live, provider, accountId) => {
  if (!live.identity || live.command?.split('/').at(-1) !== provider) {
    if (!runtime.legacyAlerted) {
      await runtime.alert(
        'orchestrator.legacy',
        'warn',
        `Cannot confirm the provider of ${tmux.session}. Please restart it deliberately.`
      );
      runtime.legacyAlerted = true;
    }
    return null;
  }
  runtime.conversation = live.identity;
  await runtime.kvSet(`pane:${runtime.nodeId}`, {
    provider,
    legacy: true,
    accountId,
    session: runtime.conversation,
  });
  await saveRoute(runtime);
  return live.identity;
};

/**
 * Leave an unknown process untouched until the owner explicitly restarts.
 * @param {TmuxDriver} driver - Session driver
 * @param {import('./types.d.ts').PaneState} [pane] - Guard snapshot, omitted for input
 */
export const validatePane = async (driver, pane) => {
  const { runtime } = driver;
  if (runtime.identityMismatch) {
    return false;
  }
  const match = await matchesPane(driver, pane);
  if (match === false) {
    await suspendInput(runtime);
  }
  return match;
};

/** @param {OrchestratorRuntime} runtime - The validated pane changed during input */
export const suspendInput = async runtime => {
  if (runtime.identityMismatch) {
    return;
  }
  runtime.identityMismatch = true;
  runtime.session = null;
  await runtime.kvSet('identityMismatch', true);
  await runtime.setState('identity mismatch');
  await runtime.alert(
    'orchestrator.identity',
    'error',
    'Orchestrator pane identity mismatch. Restart the orchestrator to resume delivery.'
  );
};

/** @param {Orchestrator} controller - Check the live pane before considering a move */
export const recoverPane = async controller => {
  const { runtime } = controller;
  const pane = await controller.tmux.paneState();
  if (pane && !pane.dead) {
    const valid = await validatePane(controller.tmuxDriver, pane);
    if (!valid) {
      return true;
    }
    if (!runtime.session) {
      return false;
    }
  }
};

/** @param {OrchestratorRuntime} runtime - Keep an old pane idle if its hooks cannot be confirmed */
export const holdLegacyPane = async runtime => {
  const pane = await runtime.kvGet(`pane:${runtime.nodeId}`);
  if (pane?.legacy) {
    if (!runtime.legacyAlerted) {
      await runtime.alert(
        'orchestrator.legacy',
        'warn',
        'Cannot confirm the running session has current hooks. Please restart it deliberately.'
      );
      runtime.legacyAlerted = true;
    }
    return true;
  }
  return false;
};
