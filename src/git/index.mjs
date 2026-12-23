import { isVespiaryError } from '#core/errors.mjs';
import { every } from '#core/schedule.mjs';
import { pushJob } from '#executor/push-job.mjs';

import { startObserver } from './ci/observer.mjs';
import { sweepBranches } from './cleanup.mjs';
import { sweepCliLogins } from './cli-login.mjs';
import { CLI_REFRESH_MS, refreshCliAccounts } from './cli-tokens.mjs';
import { MIGRATED_KEY } from './constants.mjs';
import { refreshPulls } from './delivery.mjs';
import { createDeviceFlows } from './device.mjs';
import { inspectPlaces } from './followup-places.mjs';
import { hostDeps } from './host-deps.mjs';
import { tick } from './processor.mjs';
import { registerGitRoutes } from './routes.mjs';

/** @import { Module, ModuleContext } from '#src/types.d.ts' */
/** @import { DeviceFlows } from './device.mjs' */
/** @import { GitModuleOptions } from './host-deps.mjs' */

/**
 * Creates the `default` profile from `executor.gitUser` and
 * `executor.signing` once, when an email is set, on a node with the store and no profiles yet, so
 * satellites get the identity the primary was set up with.
 *
 * @param {ModuleContext} ctx - The module context
 * @returns {Promise<void>}
 */
export const migrateExecutorIdentity = async ctx => {
  const [namespace, key] = MIGRATED_KEY;
  const done = await ctx.services.kv.get(namespace, key);
  if (done) {
    return;
  }

  const profiles = await ctx.services.git.listProfiles();
  const executor = await ctx.services.settings.get('executor');
  const email = executor.gitUser.email;
  const signing = executor.signing.enabled && executor.signing.publicKey;
  // Without an email there is nothing a host could verify to carry over;
  // doctor keeps warning about the fallback identity instead.
  if (profiles.length === 0 && email) {
    try {
      await ctx.services.git.createProfile({
        name: 'default',
        userName: executor.gitUser.name,
        userEmail: email,
        signing: signing ? 'signer' : 'none',
        publicKey: signing ? executor.signing.publicKey : null,
        signerSocket: signing ? executor.signing.socket : null,
        isDefault: true,
      });
      ctx.log.info('created the git profile default from executor.gitUser');
    } catch (error) {
      if (!isVespiaryError(error) || error.code !== 'E_CONFLICT') {
        throw error;
      }
    }
  }

  await ctx.services.kv.set(namespace, key, { at: ctx.clock.now() });
};

/** @param {ModuleContext} ctx - Daemon */
const pollQueue = ctx =>
  every(
    15000,
    () => tick(ctx),
    err => ctx.log.warn({ err }, 'Merge queue failed')
  );

/** @param {ModuleContext} ctx - Daemon */
const pollReviews = ctx =>
  every(
    5000,
    async () => {
      await ctx.services.reviews.recoverPushes(ctx.nodeId, id =>
        pushJob(ctx, id)
      );
      if (ctx.isLeader()) {
        await ctx.services.reviews.tick();
      }
    },
    err => ctx.log.warn({ err }, 'Review autopilot failed')
  );

/** @param {ModuleContext} ctx - Daemon */
const pollFollowups = ctx =>
  every(
    30000,
    async () => {
      if (ctx.isLeader()) {
        await ctx.services.followups.tick(sites => inspectPlaces(ctx, sites));
      }
    },
    err => ctx.log.warn({ err }, 'Could not check the review follow-ups')
  );

/**
 * The `git` module: accounts, profiles and mappings for the dashboard and
 * CLI, device sign-ins, job signing, and the grants satellites ask for.
 *
 * @param {GitModuleOptions} [options] - Host access, for tests
 * @returns {Module} The module
 */
export const createGitModule = (options = {}) => {
  /** @type {DeviceFlows | null} */
  let devices = null;
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  /** @type {NodeJS.Timeout|undefined} */ let ciTimer;
  /** @type {NodeJS.Timeout[]} */ let polls = [];

  return {
    name: 'git',

    /**
     * Migrates the executor's identity into a profile, and removes gh and
     * glab sign-ins no account uses, on nodes that hold the store.
     *
     * @param {ModuleContext} ctx - The module context
     * @returns {Promise<void>}
     */
    async start(ctx) {
      if (ctx.config.cluster.mode !== 'satellite') {
        await migrateExecutorIdentity(ctx);
        await sweepCliLogins(ctx.services, ctx.paths.home);
        const deps = { services: ctx.services, host: hostDeps(ctx, options) };
        ciTimer = startObserver({ ...ctx, host: deps.host });
        /** Report store failures without including credential details. */
        const warn = () =>
          ctx.log.warn('could not list git accounts for CLI refresh');
        timer = every(
          CLI_REFRESH_MS,
          async () => {
            await refreshCliAccounts(deps);
            await refreshPulls({ ...ctx, host: deps.host });
            await sweepBranches({ ...ctx, host: deps.host });
          },
          warn
        );
        /** Resume after an outage without delaying daemon startup. */
        const resume = async () => {
          try {
            await refreshCliAccounts(deps);
          } catch {
            warn();
          }
        };
        void resume();
        polls = [
          pollReviews(ctx),
          pollFollowups(ctx),
          pollQueue(ctx),
          pollIssues(ctx),
        ];
      }
    },

    /**
     * Stops the device sign-ins' timers.
     *
     * @returns {Promise<void>}
     */
    async stop() {
      polls.forEach(clearInterval);
      clearInterval(ciTimer);
      devices?.stop();
      clearInterval(timer);
    },

    /**
     * Mounts the git routes.
     *
     * @param {import('fastify').FastifyInstance} app - The /api/v1 scope
     * @param {ModuleContext} ctx - The module context
     * @returns {Promise<void>}
     */
    async routes(app, ctx) {
      const host = hostDeps(ctx, options);
      devices = createDeviceFlows({
        services: ctx.services,
        host,
        log: ctx.log.child({ component: 'git' }),
      });
      await registerGitRoutes(app, { ...ctx, host, devices });
    },
  };
};

/** @param {ModuleContext} ctx - Daemon */
const pollIssues = ctx =>
  every(
    5000,
    () => ctx.services.issues.drain(),
    () => ctx.log.warn('Will retry pending issue outcomes')
  );
