import { every, stopTimers } from '#core/schedule.mjs';
import { hostDeps } from '#git/host-deps.mjs';

import { WRITE_SWEEP_MS } from './constants.mjs';
import { wipeLeftoverRunFiles } from './credentials.mjs';
import { registerGitImportRoutes } from './git-routes.mjs';
import { createSourceGit } from './git.mjs';
import { registerSourceRoutes } from './routes.mjs';
import { createSourceTools } from './tools.mjs';
import { settleWrites } from './write-back.mjs';

/** @import { FastifyInstance } from 'fastify' */
/** @import { Module, ModuleContext } from '#src/types.d.ts' */
/** @import { SourcesModuleOptions, SourceTools, SourcesDeps, GitImportDeps } from './types.d.ts' */

/**
 * The sources manager's dependencies, from the module context. The
 * Integrations module builds them too, to test a remote.
 *
 * @param {Pick<ModuleContext, 'services' | 'paths' | 'clock' | 'log' | 'nodeId'>}
 * ctx - The services, paths, clock, logger and node id
 * @param {SourceTools} tools - sftp, scp and smbclient
 * @returns {SourcesDeps} The dependencies
 */
export const sourcesDeps = (ctx, tools) => ({
  services: ctx.services,
  paths: ctx.paths,
  tools,
  git: createSourceGit(),
  clock: ctx.clock,
  log: ctx.log.child({ component: 'sources' }),
  nodeId: ctx.nodeId,
});

/**
 * Runs `task` once at a time: a call while it runs asks for one more run
 * after it, rather than a second run beside it.
 *
 * @param {() => Promise<void>} task - The work, which never throws
 * @returns {() => Promise<void>} Runs it, or joins the run under way
 */
const oneAtATime = task => {
  /** @type {Promise<void> | null} */
  let running = null;
  let again = false;

  /**
   * Runs the task until no call asked for another run.
   *
   * @returns {Promise<void>}
   */
  const drain = async () => {
    try {
      do {
        again = false;
        await task();
      } while (again);
    } finally {
      running = null;
    }
  };

  return () => {
    if (running) {
      again = true;

      return running;
    }

    running = drain();

    return running;
  };
};

/** Bind the file and Git routes with fresh dependencies for each request.
 * @param {FastifyInstance} app - API scope
 * @param {ModuleContext} ctx - Daemon
 * @param {SourceTools} tools - Remote commands
 * @param {SourcesModuleOptions} options - Host access overrides */
const mountRoutes = (app, ctx, tools, options) => {
  registerSourceRoutes(app, {
    ...ctx,
    /**
     * The sources dependencies, built per request.
     *
     * @returns {SourcesDeps} The dependencies
     */
    sources: () => sourcesDeps(ctx, tools),
  });
  registerGitImportRoutes(app, {
    ...ctx,
    /**
     * The Git import dependencies, built per request.
     *
     * @returns {GitImportDeps} The dependencies
     */
    gitImport: () => ({
      services: ctx.services,
      host: hostDeps(ctx, { fetch: options.fetch }),
      home: ctx.paths.home,
    }),
  });
};

/**
 * Project sources, on every node with the store: file remotes and their
 * routes, and the writes back to them. Each node applies the approved writes
 * of the jobs it ran, since it holds their snapshot repository; it looks on
 * every approval event and once a minute.
 *
 * @param {SourcesModuleOptions}
 * [options] - Fakes (tools, and fetch for Git hosts) and the sweep interval,
 * for tests
 * @returns {Module} The module
 */
export const createSourcesModule = (options = {}) => {
  const tools = options.tools ?? createSourceTools();
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  /** @type {(() => void) | undefined} */
  let unsubscribe;

  return {
    name: 'sources',

    /**
     * Starts the sweep and the approval listener; satellites hold no
     * credentials and run neither.
     *
     * @param {ModuleContext} ctx - The module context
     * @returns {Promise<void>}
     */
    async start(ctx) {
      if (ctx.config.cluster.mode === 'satellite') {
        return;
      }

      const deps = sourcesDeps(ctx, tools);
      const startedAt = Date.now() - process.uptime() * 1000;

      try {
        const wiped = await wipeLeftoverRunFiles(ctx.paths.home, startedAt);

        if (wiped > 0) {
          deps.log.info({ wiped }, 'removed run files a crash left');
        }
      } catch (error) {
        deps.log.warn({ err: error }, 'could not remove leftover run files');
      }

      // A sweep claims writes: two side by side could claim two writes of
      // one project.
      const sweep = oneAtATime(async () => {
        try {
          await settleWrites(deps);
        } catch (error) {
          deps.log.warn({ err: error }, 'source write sweep failed');
        }
      });

      timer = every(options.intervalMs ?? WRITE_SWEEP_MS, sweep, error =>
        deps.log.warn({ err: error }, 'source write sweep failed')
      );
      unsubscribe = ctx.events.on('approval.*', () => {
        void sweep();
      });
    },

    /**
     * Stops the listener and the sweep. A write being applied finishes.
     *
     * @returns {Promise<void>}
     */
    async stop() {
      unsubscribe?.();
      unsubscribe = undefined;
      await stopTimers([timer]);
      timer = undefined;
    },

    /**
     * Mounts the file remote, snapshot and write-back routes.
     *
     * @param {FastifyInstance} app - The /api/v1 scope
     * @param {ModuleContext} ctx - The module context
     * @returns {Promise<void>}
     */
    async routes(app, ctx) {
      mountRoutes(app, ctx, tools, options);
    },
  };
};
