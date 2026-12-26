import { hostDeps } from '#git/host-deps.mjs';
import { GITHUB_API } from '#runners/github/constants.mjs';
import { sourcesDeps } from '#sources/index.mjs';
import { createSourceTools } from '#sources/tools.mjs';

import { registerIntegrationRoutes } from './routes.mjs';

/** @import { SourcesDeps } from '#sources/types.d.ts' */
/** @import { FastifyInstance } from 'fastify' */
/** @import { Module, ModuleContext } from '#src/types.d.ts' */
/** @import { IntegrationsModuleOptions, TestDeps } from './types.d.ts' */

/**
 * No chat hub: a daemon without the messaging module tests no channel.
 *
 * @returns {null} None
 */
const noHub = () => null;

/**
 * What the integrations' tests reach on this node: the hosts, GitHub, the
 * file remotes' tools and the chat hub.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {IntegrationsModuleOptions} options - Fakes and the hub
 * @returns {TestDeps} The dependencies
 */
const testDeps = (ctx, options) => {
  const fetcher = options.fetch ?? globalThis.fetch;
  const tools = options.sourceTools ?? createSourceTools();

  return {
    services: ctx.services,
    home: ctx.paths.home,
    now: ctx.clock.now.bind(ctx.clock),
    fetch: fetcher,
    localFetch: options.fetch,
    git: hostDeps(ctx, { fetch: options.fetch }),
    github: {
      fetch: fetcher,
      apiUrl: GITHUB_API,
      now: ctx.clock.now.bind(ctx.clock),
      ...options.github,
    },
    hub: options.hub ?? noHub,
    /**
     * The sources dependencies, built when a remote is tested.
     *
     * @returns {SourcesDeps} The dependencies
     */
    sources: () => sourcesDeps(ctx, tools),
  };
};

/**
 * The Integrations umbrella: one list of every connection to something
 * outside (provider accounts and local models, git accounts, file remotes,
 * GitHub Actions runner pools, chat channels), with each one's test and
 * removal. It owns no records: each group's service does.
 *
 * @param {IntegrationsModuleOptions} [options] - Fakes for tests, and the
 * messaging module's hub
 * @returns {Module} The module
 */
export const createIntegrationsModule = (options = {}) => ({
  name: 'integrations',

  /**
   * Mounts the integration routes.
   *
   * @param {FastifyInstance} app - The /api/v1 scope
   * @param {ModuleContext} ctx - The module context
   * @returns {Promise<void>}
   */
  async routes(app, ctx) {
    registerIntegrationRoutes(app, { ...ctx, tests: testDeps(ctx, options) });
  },
});
