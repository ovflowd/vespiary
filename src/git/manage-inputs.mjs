import { z } from 'zod';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { GitRouteContext } from './routes.mjs' */
/** @import { HostDeps } from './types.d.ts' */

export const idParams = z.strictObject({ id: z.string().min(1).max(100) });

export const projectParams = z.strictObject({
  project: z.string().min(1).max(100),
});

export const mappingBody = z.strictObject({
  account: z.string().min(1).max(100).nullable().default(null),
  profile: z.string().min(1).max(100).nullable().default(null),
  tools: z.boolean().default(false),
});

export const tokenParams = z.strictObject({
  project: z.string().min(1).max(100),
  use: z.enum(['git', 'github-projects']),
});

export const tokenBody = z.strictObject({
  secret: z.string().trim().min(1).max(32_768),
});

export const projectsAccountBody = z.strictObject({
  account: z.string().min(1).max(100).nullable(),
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
