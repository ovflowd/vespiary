/**
 * What a provider's own settings give a run nothing else decided for. The
 * queue puts the swarm's choices between these (`services/queue/model.mjs`).
 */

import { validEffort } from './effort.mjs';

/** @import { Settings } from './types.d.ts' */

/**
 * @param {Settings['providers']} providers - Provider settings
 * @param {string} provider - Provider id
 * @returns {{model:string|null,effort:string|null}} Null leaves it to the CLI
 */
export const providerDefault = (providers, provider) => {
  const settings = providers[/** @type {keyof typeof providers} */ (provider)];
  return {
    model:
      settings.preferredModels[0] ??
      ('model' in settings ? settings.model : null),
    effort: ('defaultEffort' in settings && settings.defaultEffort) || null,
  };
};

/**
 * @param {Settings['providers']} providers - Provider settings
 * @param {string} provider - Provider id
 * @param {string|null} model - The model the run uses
 * @returns {string|null} The provider's default level, where that model has it
 */
export const providerEffort = (providers, provider, model) => {
  const { effort } = providerDefault(providers, provider);
  return validEffort({ provider, model, effort }) ? effort : null;
};

/**
 * An orchestrator takes its own model and effort, else its provider's.
 * @param {Settings['orchestrator']} orchestrator - Its settings
 * @param {Settings['providers']} providers - Provider settings
 * @returns {Settings['orchestrator']} The settings it launches with
 */
export const orchestratorLaunch = (orchestrator, providers) => {
  const { provider } = orchestrator;
  const model =
    orchestrator.model ?? providerDefault(providers, provider).model;
  const effort =
    orchestrator.effort ?? providerEffort(providers, provider, model);
  return {
    ...orchestrator,
    model,
    ...(effort !== null && {
      effort: /** @type {Settings['orchestrator']['effort']} */ (effort),
    }),
  };
};
