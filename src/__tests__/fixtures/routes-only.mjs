import { createDefaultModules } from '#src/modules.mjs';

/** @import { Module } from '#src/types.d.ts' */

/**
 * Every module with its routes only: route mounting needs no started module,
 * and a test that calls routes should run no orchestrator or chat bot.
 *
 * @returns {Module[]} The modules
 */
export const routesOnly = () =>
  createDefaultModules().map(module => ({
    name: module.name,
    ...(module.routes && { routes: module.routes.bind(module) }),
    ...(module.rootRoutes && { rootRoutes: module.rootRoutes.bind(module) }),
  }));
