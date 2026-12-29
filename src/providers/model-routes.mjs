import { z } from 'zod';

import { authOf } from '#api/auth/caller.mjs';
import { queryFlag } from '#api/query-schemas.mjs';
import { idParams, validate } from '#api/validation.mjs';
import { effortLevels } from '#config/effort.mjs';
import { invalid } from '#core/errors.mjs';

import {
  configuredCatalogue,
  discoverModels,
  extendedContext,
  modelDefaults,
  preferredAndSavedModels,
} from './catalogue.mjs';
import { installedContexts } from './local/catalogue.mjs';
import { localModelName } from './local/models.mjs';
import { LOCAL_RUNTIMES } from './local/runtimes.mjs';
import { getProvider } from './registry.mjs';

/** @import { FastifyRequest } from 'fastify' */
/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { Settings } from '#config/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { DetectResult, Detector, ProviderAdapter } from './types.d.ts' */

export const detectQuery = z.strictObject({ refresh: queryFlag });

export const providerModelsQuery = detectQuery.extend({
  account: z.string().max(64).optional(),
});

/**
 * The models a local runtime on this node has, marking the configured one.
 *
 * @param {ProviderAdapter} adapter - The provider
 * @param {Settings} all - Every settings section
 * @param {DetectResult} detected - What detection found
 * @returns {Promise<Record<string, unknown>>} The runtime's models and state
 * @throws {VespiaryError} E_INVALID for a provider that is not local
 */
const localModels = async (adapter, all, detected) => {
  const local = detected.local;
  const runtime =
    LOCAL_RUNTIMES[/** @type {keyof typeof LOCAL_RUNTIMES} */ (adapter.id)];
  if (!local || !runtime) {
    throw invalid(
      `${adapter.label} is not a local model runtime: only ollama and mlx list models`
    );
  }

  const settings = /** @type {{ model?: string | null }} */ (
    all.providers[/** @type {keyof Settings['providers']} */ (adapter.id)]
  );
  const configured = settings.model ?? null;
  const name = localModelName(runtime, configured);
  const contexts = await installedContexts();

  return {
    provider: adapter.id,
    url: local.url,
    supported: local.supported,
    running: local.running,
    version: local.version ?? null,
    model: configured,
    modelPulled: local.modelPulled,
    models: local.models.map(model => ({
      ...model,
      context: contexts.get(`${adapter.id}/${model.name}`),
      configured: model.name === name,
    })),
  };
};

/**
 * `GET /providers/:id/models`: a refresh asks the runtime again, for an
 * admin only, like the status routes.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {Detector} detector - The caching detector
 * @param {FastifyRequest} request - The request
 * @returns {Promise<Record<string, unknown>>} The runtime's models
 */
export const modelsRoute = async (ctx, detector, request) => {
  const { id } = validate(idParams, request.params);
  const { refresh, account } = validate(providerModelsQuery, request.query);
  const force = refresh && authOf(request).role === 'admin';
  const adapter = getProvider(id);
  const all = await ctx.services.settings.getAll();
  const settings =
    all.providers[/** @type {keyof Settings['providers']} */ (id)];
  const { preferredModels } = settings;
  const defaults = await modelDefaults(ctx, all, id);
  if (!(id in LOCAL_RUNTIMES)) {
    const listing = await discoverModels(ctx, id, force, account);
    return {
      provider: id,
      preferredModels,
      defaults: { ...defaults, cliModel: listing.cliModel },
      efforts: effortLevels(id),
      ...(id === 'claude' && { extendedContext: extendedContext(settings) }),
      models: configuredCatalogue(
        id,
        settings,
        preferredAndSavedModels(all, id),
        listing
      ),
    };
  }
  const detected = await detector.detect(adapter.id, all.providers, {
    force,
  });

  const local = await localModels(adapter, all, detected);
  return {
    ...local,
    preferredModels,
    defaults,
  };
};
