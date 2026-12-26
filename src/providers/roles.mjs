import { providerDefault } from '#config/provider-default.mjs';
import { MAIN_ORCHESTRATOR } from '#config/sections/agents.mjs';

import { getProvider } from './registry.mjs';

/** @import { JobMode } from './types.d.ts' */
/** @import { Settings } from '#config/types.d.ts' */
/**
 * @import {
 *   Capabilities,
 *   DetectResult,
 *   ProviderAdapter,
 *   ProvidersRoleQuery,
 * } from './types.d.ts'
 */

/**
 * Why the orchestrator cannot run in the asked mode, or null when it can.
 *
 * @param {ProviderAdapter} adapter - The orchestrator's provider
 * @param {Capabilities} caps - Its capabilities in this configuration
 * @param {ProvidersRoleQuery['mode']} mode - The orchestrator mode
 * @returns {string | null} The problem, or null
 */
const modeProblem = (adapter, caps, mode) => {
  if (mode === 'tmux' && !caps.interactive) {
    return `${adapter.label} has no interactive mode: use mode headless`;
  }

  if (mode === 'headless' && !caps.headless) {
    return `${adapter.label} has no headless mode: use mode tmux`;
  }

  return null;
};

/**
 * `roleProblem` for an adapter in hand (an injected one too), with what
 * detection found when it is known: it can narrow the capabilities (Grok over
 * OpenCode). Capabilities follow the model the role runs, the role's own
 * before the provider's, since for Perplexity the model decides what it can
 * do. When the role is beyond the provider, its own reason wins over the
 * generic one.
 *
 * @param {ProviderAdapter} adapter - The provider asked to fill the role
 * @param {ProvidersRoleQuery} query - The role, its model and mode, and the
 * `providers` settings
 * @param {DetectResult | null} [detected] - What detection found
 * @param {boolean} [choosingModel] - Check capabilities before a model is chosen
 * @returns {string | null} Why the provider cannot fill the role, or null when
 * it can
 */
export const adapterRoleProblem = (
  adapter,
  query,
  detected = null,
  choosingModel = false
) => {
  const provider = adapter.id;
  const settings = query.providers[provider] ?? {};
  if (settings.enabled === false) {
    return `${adapter.label} is disabled (providers.${provider}.enabled)`;
  }

  // Perplexity's Agent API supports more roles than its Sonar default.
  let caps;
  if (choosingModel && provider === 'perplexity') {
    caps = adapter.capabilities;
  } else {
    const modelSettings = query.model
      ? { ...settings, model: query.model }
      : settings;

    caps = adapter.capabilitiesFor(modelSettings, detected);
  }
  const ownProblem = choosingModel
    ? null
    : adapter.checkRole({ ...query, settings, detected });
  if (query.role !== 'orchestrator') {
    return caps.swarm
      ? ownProblem
      : (ownProblem ?? `${adapter.label} cannot run swarm jobs`);
  }

  if (!caps.orchestrator) {
    return ownProblem ?? `${adapter.label} cannot orchestrate`;
  }

  return modeProblem(adapter, caps, query.mode) ?? ownProblem;
};

/**
 * Why `provider` cannot fill `query.role` with these settings, or null when it
 * can.
 *
 * @param {string} provider - The provider id
 * @param {ProvidersRoleQuery} query - The role, its model and mode, and the
 * `providers` settings
 * @param {DetectResult | null} [detected] - What detection found
 * @param {boolean} [choosingModel] - Check capabilities before a model is chosen
 * @returns {string | null} The problem, or null
 */
export const roleProblem = (
  provider,
  query,
  detected = null,
  choosingModel = false
) => adapterRoleProblem(getProvider(provider), query, detected, choosingModel);

/**
 * A review needs worktree tools even when the job is read-only.
 * @param {string} kind - Queued job kind
 * @param {JobMode} mode - Job permissions
 * @returns {Pick<ProvidersRoleQuery,'role'|'jobMode'>} Execution role
 */
export const jobRoleQuery = (kind, mode) => ({
  role: kind === 'review' ? 'review' : 'swarm',
  jobMode: mode,
});

/**
 * The problems of each orchestrator's provider: `main` (the section's own
 * fields) always, an extra one while it is enabled, so a disabled one keeps
 * its choice until it is switched on again.
 *
 * @param {Settings} all - Every settings section
 * @returns {string[]} The problems, prefixed with the orchestrator
 */
const orchestratorProblems = all => {
  const section = all.orchestrator;
  const specs = [
    { ...section, id: MAIN_ORCHESTRATOR, enabled: true },
    ...section.instances,
  ];
  const problems = [];
  for (const spec of specs.filter(item => item.enabled)) {
    const problem = roleProblem(spec.provider, {
      role: 'orchestrator',
      model: spec.model ?? providerDefault(all.providers, spec.provider).model,
      mode: spec.mode,
      providers: all.providers,
    });
    if (problem) {
      const where =
        spec.id === MAIN_ORCHESTRATOR
          ? 'orchestrator'
          : `orchestrator.instances[${spec.id}]`;
      problems.push(`${where}: ${problem}`);
    }
  }

  return problems;
};

/**
 * The problems of the swarm's provider and, when reviews are on, its
 * reviewer's.
 *
 * @param {Settings} all - Every settings section
 * @returns {string[]} The problems, prefixed with the section
 */
const swarmProblems = all => {
  const { swarm, providers } = all;
  const problems = [];
  const problem = roleProblem(swarm.provider, {
    role: 'swarm',
    model: providers[swarm.provider].preferredModels[0] ?? swarm.model,
    jobMode: swarm.defaultMode,
    providers,
  });
  if (problem) {
    problems.push(`swarm: ${problem}`);
  }

  if (!swarm.review.enabled) {
    return problems;
  }

  const reviewer = swarm.review.provider ?? swarm.provider;
  const reviewProblem = roleProblem(reviewer, {
    role: 'review',
    model:
      providers[reviewer].preferredModels[0] ??
      (reviewer === swarm.provider ? swarm.model : null),
    jobMode: 'ro',
    providers,
  });
  if (reviewProblem) {
    problems.push(`swarm.review: ${reviewProblem}`);
  }

  return problems;
};

/**
 * Finds incompatible provider roles affected by a settings section.
 *
 * @param {string} section - The settings section being changed
 * @param {Settings} all - Every settings section
 * @returns {string[]} Provider role problems
 */
const providerRoleProblems = (section, all) => [
  ...(section === 'orchestrator' || section === 'providers'
    ? orchestratorProblems(all)
    : []),
  ...(section === 'swarm' || section === 'providers' ? swarmProblems(all) : []),
];

/**
 * Rejects new role problems while allowing changes around legacy settings.
 *
 * @param {string} section - The settings section being changed
 * @param {Settings} all - Every settings section, with the change applied
 * @param {Settings} [previous] - Settings before the write
 * @returns {string | undefined} New problems joined, or undefined when there are none
 */
export const validateProviderRoles = (section, all, previous) => {
  const prior = new Set(previous && providerRoleProblems(section, previous));
  const problems = providerRoleProblems(section, all).filter(
    problem => !prior.has(problem)
  );
  return problems.length > 0 ? problems.join('; ') : undefined;
};
