import { join } from 'node:path';

import {
  applyAccountPatch,
  MAIN_ORCHESTRATOR,
  orchestratorInstanceSchema,
} from '#config/sections/agents.mjs';
import { conflict, notFound } from '#core/errors.mjs';
import { parseInput } from '#core/validation.mjs';

import { KV, TMUX_SESSION } from './constants.mjs';

/** @import { Session, SessionMode } from './types.d.ts' */
/** @import { Settings } from '#config/types.d.ts' */
/** @import { ProviderRoute } from './failover-types.d.ts' */
/** @import { Paths } from '#core/types.d.ts' */
/**
 * @import {
 *   OrchestratorIdentity,
 *   OrchestratorSpec,
 * } from './types.d.ts'
 */

/** @typedef {Settings['orchestrator']} OrchestratorSection */

/** The fields each orchestrator has of its own. */
const OWN_FIELDS = /** @type {const} */ ([
  'provider',
  'model',
  'effort',
  'account',
  'accountFailover',
  'fallbacks',
  'mode',
  'enabled',
]);

/** The token scope and label prefix of every orchestrator but `main`. */
const SCOPE_PREFIX = 'orchestrator:';

/**
 * Every configured orchestrator, `main` (the section's own fields) first.
 *
 * @param {OrchestratorSection} section - The `orchestrator` section
 * @returns {OrchestratorSpec[]} The orchestrators
 */
export const orchestratorSpecs = section => [
  {
    id: MAIN_ORCHESTRATOR,
    provider: section.provider,
    ...(section.fallbacks && { fallbacks: section.fallbacks }),
    model: section.model,
    ...(section.effort !== undefined ? { effort: section.effort } : {}),
    account: section.account,
    ...(section.accountFailover !== undefined && {
      accountFailover: section.accountFailover,
    }),
    mode: section.mode,
    enabled: section.enabled,
  },
  ...section.instances,
];

/**
 * The section as one orchestrator sees it: the shared prompt, guard and
 * routing with its own provider, model, account, mode and switch. A removed
 * orchestrator reads as disabled, so its controller stops.
 *
 * @param {OrchestratorSection} section - The `orchestrator` section
 * @param {string} id - The orchestrator
 * @returns {OrchestratorSection} Its settings
 */
export const settingsFor = (section, id) => {
  const spec = orchestratorSpecs(section).find(item => item.id === id);
  if (!spec) {
    return { ...section, enabled: false };
  }

  return {
    ...section,
    ...spec,
    fallbacks: spec.fallbacks,
    accountFailover: spec.accountFailover,
    effort: spec.effort,
  };
};

/**
 * Where one orchestrator keeps its state, folder, token and tmux session.
 * `main` keeps the names a single orchestrator always had, so an upgrade
 * adopts its running session and continues its conversation.
 *
 * @param {string} id - The orchestrator
 * @param {Pick<Paths, 'home' | 'orchestrator'>} paths - The data paths
 * @returns {OrchestratorIdentity} Its names
 */
export const identityOf = (id, paths) => {
  if (id === MAIN_ORCHESTRATOR) {
    return {
      id,
      kv: KV,
      dir: paths.orchestrator,
      scope: 'orchestrator',
      actor: 'token:orchestrator',
      tmuxSession: TMUX_SESSION,
    };
  }

  return {
    id,
    kv: `${KV}:${id}`,
    dir: join(paths.home, 'orchestrators', id),
    scope: `${SCOPE_PREFIX}${id}`,
    actor: `token:${SCOPE_PREFIX}${id}`,
    tmuxSession: `${TMUX_SESSION}-${id}`,
  };
};

/**
 * The orchestrator a token scope belongs to.
 *
 * @param {string | null | undefined} scope - The token's scope
 * @returns {string | null} Its id, or null for any other token
 */
export const orchestratorOfScope = scope => {
  if (scope === 'orchestrator') {
    return MAIN_ORCHESTRATOR;
  }

  return scope?.startsWith(SCOPE_PREFIX)
    ? scope.slice(SCOPE_PREFIX.length)
    : null;
};

/**
 * The orchestrator an actor (`token:<label>`, as audit rows and `created_by`
 * hold it) is.
 *
 * @param {string | null | undefined} actor - The actor
 * @returns {string | null} Its id, or null for anyone else
 */
export const orchestratorOfActor = actor =>
  actor?.startsWith('token:') ? orchestratorOfScope(actor.slice(6)) : null;

/**
 * The section patch that adds an orchestrator.
 *
 * @param {OrchestratorSection} section - The current section
 * @param {unknown} input - The new orchestrator, validated here
 * @returns {Partial<OrchestratorSection>} The patch
 */
export const addInstancePatch = (section, input) => {
  const spec = parseInput(orchestratorInstanceSchema, input, 'orchestrator');
  if (orchestratorSpecs(section).some(item => item.id === spec.id)) {
    throw conflict(`orchestrator ${spec.id} already exists`);
  }

  return { instances: [...section.instances, spec] };
};

/**
 * The section patch that changes one orchestrator's own fields; `main`'s are
 * the section's top-level fields.
 *
 * @param {OrchestratorSection} section - The current section
 * @param {string} id - The orchestrator
 * @param {Partial<Omit<OrchestratorSpec, 'id'>>} patch - The fields to change
 * @returns {Partial<OrchestratorSection>} The patch
 */
export const updateInstancePatch = (section, id, patch) => {
  const own = Object.fromEntries(
    OWN_FIELDS.filter(key => patch[key] !== undefined).map(key => [
      key,
      patch[key],
    ])
  );
  applyAccountPatch(settingsFor(section, id), own);
  if (id === MAIN_ORCHESTRATOR) {
    return own;
  }

  const index = section.instances.findIndex(item => item.id === id);
  if (index === -1) {
    throw notFound(`orchestrator ${id} not found`);
  }

  const instances = section.instances.map((item, at) =>
    at === index
      ? parseInput(
          orchestratorInstanceSchema,
          { ...item, ...own },
          'orchestrator'
        )
      : item
  );

  return { instances };
};

/**
 * The section patch that removes an orchestrator. `main` cannot be removed,
 * only disabled.
 *
 * @param {OrchestratorSection} section - The current section
 * @param {string} id - The orchestrator
 * @returns {Partial<OrchestratorSection>} The patch
 */
export const removeInstancePatch = (section, id) => {
  if (id === MAIN_ORCHESTRATOR) {
    throw conflict(
      'the main orchestrator cannot be removed; disable it instead'
    );
  }

  if (!section.instances.some(item => item.id === id)) {
    throw notFound(`orchestrator ${id} not found`);
  }

  return { instances: section.instances.filter(item => item.id !== id) };
};

/**
 * @param {OrchestratorSection} settings - Session settings
 * @returns {Pick<OrchestratorSpec,'provider'|'model'|'effort'|'mode'>} Active target
 */
const displayTarget = ({ provider, model, effort, mode }) => ({
  provider,
  model,
  effort,
  mode,
});

/**
 * @param {OrchestratorSection} settings - Target and policy at launch
 * @returns {ReturnType<typeof displayTarget> & Pick<OrchestratorSection,
 * 'account' | 'accountFailover'>}
 * The target with account selection settings included.
 */
export const launchTarget = settings => ({
  ...displayTarget(settings),
  account: settings.account,
  accountFailover: settings.accountFailover,
});

/**
 * Show pending changes alongside the active session.
 * @param {OrchestratorSection} settings - Saved target
 * @param {Session|null} session - Running target
 * @param {ProviderRoute} route - Where it runs during an outage
 * @returns {{provider: Session['provider'], model: string | null, effort:
 * Session['effort'], configured: ReturnType<typeof displayTarget> &
 * Partial<Pick<OrchestratorSection, 'account' | 'accountFailover'>> &
 * {fallbacks: OrchestratorSection['fallbacks']}, failover?: {from:
 * Session['provider'], since: number, reason: string | undefined},
 * modelChange?: string, modeChange?: string, mode: SessionMode}}
 * The effective target alongside the configured preferences.
 */
export const statusTarget = (settings, session, route) => {
  const { since, reason } = route;
  const fallback = Boolean(session && route.alternate);
  // A fallback runs its own default model; its saved target is not pending.
  const pending = fallback ? null : session;
  const { provider, model, effort, mode } = session ?? settings;
  return {
    provider,
    model,
    effort,
    configured: {
      ...displayTarget(settings),
      fallbacks: settings.fallbacks,
      ...(settings.account && {
        account: settings.account,
        accountFailover: settings.accountFailover,
      }),
    },
    ...(fallback && { failover: { from: settings.provider, since, reason } }),
    ...(pending &&
      pending.model !== settings.model && {
        modelChange: `restart to apply ${settings.model ?? 'the provider default model'}`,
      }),
    ...(pending &&
      pending.mode !== settings.mode && {
        modeChange: `mode change pending: ${settings.mode} (applies on restart)`,
      }),
    mode,
  };
};
