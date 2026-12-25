import { z } from 'zod';

import { profileBody } from './inputs.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { GitRouteContext } from './routes.mjs' */
/** @import { HostDeps } from './types.d.ts' */

export const idParams = z.strictObject({ id: z.string().min(1).max(100) });

export const projectParams = z.strictObject({
  project: z.string().min(1).max(100),
});

export const accountPatch = z.strictObject({
  label: z.string().trim().min(1).max(64).optional(),
  apiUrl: z
    .url({ protocol: /^https?$/ })
    .nullable()
    .optional(),
  username: z.string().trim().min(1).max(100).nullable().optional(),
  clientId: z.string().trim().min(1).max(200).nullable().optional(),
  secret: z.string().min(1).max(32_768).optional(),
  expiresAt: z.number().int().positive().nullable().optional(),
  isDefault: z.boolean().optional(),
});

export const profilePatch = profileBody.partial().extend({
  expectedUpdatedAt: z.number().int().optional(),
  publicKey: profileBody.shape.publicKey.nullable(),
  signing: profileBody.shape.signing.removeDefault().optional(),
  generate: z.boolean().optional(),
  isDefault: z.boolean().optional(),
});

export const mappingBody = z.strictObject({
  account: z.string().min(1).max(100).nullable().default(null),
  profile: z.string().min(1).max(100).nullable().default(null),
  tools: z.boolean().default(false),
});

/**
 * What a check needs from the route context.
 *
 * @param {GitRouteContext} ctx - The route context
 * @returns {{ services: ModuleContext['services'], host: HostDeps, home: string }}
 * The check dependencies
 */
export const checkDeps = ctx => ({
  services: ctx.services,
  host: ctx.host,
  home: ctx.paths.home,
});
