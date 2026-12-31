import { getTunnelHub } from '#cluster/tunnel/hub.mjs';
import { isVespiaryError } from '#core/errors.mjs';
import { every, stopTimers } from '#core/schedule.mjs';
import { pushJob, servePushes } from '#executor/push-job.mjs';

import { sweepBranches } from './branches/cleanup.mjs';
import { cancelReplaced } from './ci/cancel.mjs';
import { CI_TICK_MS } from './ci/constants.mjs';
import { startObserver } from './ci/observer.mjs';
import { sweepCliLogins } from './cli-login.mjs';
import { CLI_REFRESH_MS, refreshCliAccounts } from './cli-tokens.mjs';
import { MIGRATED_KEY } from './constants.mjs';
import { CREDENTIAL_RETRY_MS } from './credential-wait.mjs';
import { refreshPulls } from './delivery.mjs';
import { createDeviceFlows } from './device.mjs';
import { inspectPlaces } from './followup-places.mjs';
import { hostDeps } from './host-deps.mjs';
import { inspectLanded } from './landed-work.mjs';
import { tick } from './queue/processor.mjs';
import { registerGitRoutes } from './routes.mjs';

/** @import { FastifyInstance } from 'fastify' */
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

/** @param {ModuleContext} ctx - Daemon
 * @param {AbortSignal} signal - Ends the pass under way
 * @returns {NodeJS.Timeout} The handle for stopping merge-queue polling.
 */
const pollQueue = (ctx, signal) =>
  every(
    15000,
    () => tick(ctx, signal),
    err => ctx.log.warn({ err }, 'Merge queue failed')
  );

/**
 * Publication has a timer of its own: a slow push must not hold up reviews.
 *
 * @param {ModuleContext} ctx - Daemon
 * @returns {NodeJS.Timeout}
 * The handle for stopping push-recovery polling.
 */
const pollRecovery = ctx =>
  every(
    5000,
    async () => {
      if (ctx.config.cluster.mode === 'member') {
        await servePushes(ctx);
      }
      const hub = getTunnelHub(ctx);
      await ctx.services.reviews.recoverPushes(
        node =>
          node === ctx.nodeId ||
          Boolean(
            hub &&
            hub.connected(node) &&
            hub.info(node).ops?.includes('git.saved')
          ),
        id => pushJob(ctx, id)
      );
    },
    err => ctx.log.warn({ err }, 'Publication retry failed')
  );

/**
 * @param {ModuleContext} ctx - Daemon
 * @returns {NodeJS.Timeout}
 * The handle for stopping review polling.
 */
const pollReviews = ctx =>
  every(
    5000,
    async () => {
      if (ctx.isLeader()) {
        await ctx.services.reviews.tick();
      }
    },
    err => ctx.log.warn({ err }, 'Review autopilot failed')
  );

/**
 * @param {ModuleContext} ctx - Daemon
 * @returns {NodeJS.Timeout}
 * The handle for stopping periodic follow-up inspection.
 */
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
 * @param {ModuleContext} ctx - Daemon
 * @returns {NodeJS.Timeout} The handle for stopping finished-review cleanup.
 */
const pollLoops = ctx =>
  every(
    60000,
    async () => {
      if (ctx.isLeader()) {
        await ctx.services.reviews.endFinished((sites, stale) =>
          inspectLanded(ctx, sites, stale)
        );
      }
    },
    err => ctx.log.warn({ err }, 'Could not check the waiting review loops')
  );

/** Start observation and periodic refresh in the same order as startup.
 * @param {ModuleContext} ctx - Daemon
 * @param {{services:ModuleContext['services'],host:ReturnType<typeof hostDeps>}} deps - Account services
 * @param {AbortSignal} signal - Queue shutdown
 * @returns {NodeJS.Timeout[]} Active timer handles for shutdown.
 */
const startTimers = (ctx, deps, signal) => {
  const observer = startObserver({ ...ctx, host: deps.host });
  /**
   * Report store failures without including credential details.
   * @returns {void}
   */
  const warn = () =>
    ctx.log.warn('could not list git accounts for CLI refresh');
  const refresh = every(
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
  return [
    observer,
    every(
      CI_TICK_MS,
      () => cancelReplaced({ ...ctx, host: deps.host }),
      () => ctx.log.warn('Could not check replaced commits for queued runs')
    ),
    every(CREDENTIAL_RETRY_MS, () => refreshCliAccounts(deps, true), warn),
    refresh,
    pollRecovery(ctx),
    pollReviews(ctx),
    pollFollowups(ctx),
    pollLoops(ctx),
    pollQueue(ctx, signal),
    pollIssues(ctx),
  ];
};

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
  /** @type {NodeJS.Timeout[]} */
  let timers = [];
  let stopping = new AbortController();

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
        stopping = new AbortController();
        timers = startTimers(ctx, deps, stopping.signal);
      }
    },

    /**
     * Stops the device sign-ins and the timers, once their runs ended.
     *
     * @returns {Promise<void>}
     */
    async stop() {
      devices?.stop();
      stopping.abort();
      await stopTimers(timers);
    },

    /**
     * Mounts the git routes.
     *
     * @param {FastifyInstance} app - The /api/v1 scope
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

/**
 * @param {ModuleContext} ctx - Daemon
 * @returns {NodeJS.Timeout} The handle for stopping queued issue delivery.
 */
const pollIssues = ctx =>
  every(
    5000,
    () => ctx.services.issues.drain(),
    () => ctx.log.warn('Will retry pending issue outcomes')
  );
