import { createDefaultModules } from '#src/modules.mjs';

/** @import { Module } from '#src/types.d.ts' */

/**
 * Every module with its routes only: route mounting needs no started module,
 * and nothing here should run an orchestrator or a chat bot.
 *
 * @returns {Module[]} The modules
 */
export const routeModules = () =>
  createDefaultModules().map(module => ({
    name: module.name,
    ...(module.routes && { routes: module.routes.bind(module) }),
    ...(module.rootRoutes && { rootRoutes: module.rootRoutes.bind(module) }),
  }));
