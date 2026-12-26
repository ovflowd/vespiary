import { z } from 'zod';

import { authOf } from '#api/auth/caller.mjs';
import { visibleProject } from '#api/auth/scope/visibility.mjs';
import { queryFlag } from '#api/query-schemas.mjs';
import { validate } from '#api/validation.mjs';

/** @import { FastifyRequest } from 'fastify' */
/** @import { ModuleContext } from '#src/types.d.ts' */

export const detectQuery = z.strictObject({ refresh: queryFlag });

export const providerModelsQuery = detectQuery.extend({
  account: z.string().max(64).optional(),
});

export const providerListQuery = detectQuery.extend({
  project: z.string().min(1).optional(),
  nodeAffinity: z.string().min(1).optional(),
});

/**
 * @param {ModuleContext} ctx - Daemon services
 * @param {FastifyRequest} request - Provider list request
 * @returns {Promise<{ refresh: boolean; target?: undefined; } | { refresh: boolean; target: { overrides: Record<string, unknown>; nodeAffinity: string | undefined; }; }>} Refresh options and any project-specific target overrides.
 */
export const listOptions = async (ctx, request) => {
  const { refresh, project, nodeAffinity } = validate(
    providerListQuery,
    request.query
  );
  if (!project) {
    return { refresh };
  }
  const { providerOverrides } = await visibleProject(
    ctx.services,
    authOf(request),
    project
  );
  return { refresh, target: { overrides: providerOverrides, nodeAffinity } };
};
