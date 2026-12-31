import { getQueue, getUsage } from '#cluster/queue.mjs';
import { CLI_ENTRY } from '#core/shell.mjs';
import { createDetector, detectorOf } from '#providers/detector.mjs';
import { LEASE_TTL_MS } from '#services/constants.mjs';
import { createSourceTools } from '#sources/tools.mjs';

import { cloneReports } from './clone-holds.mjs';
import {
  END_GRACE_MS,
  EXECUTOR_DEFAULTS,
  KILL_SLACK_MS,
} from './constants.mjs';
import { protectsWrappers } from './controls.mjs';
import { NO_DEBUG_SIGNAL } from './debug-signal.mjs';
import { diskSpace } from './disk-room.mjs';
import { createGitGrants } from './git-access/grants.mjs';
import { gitEnvironmentFrom } from './git.mjs';
import { jobActivity } from './job-activity.mjs';
import { jobGroups } from './job-group.mjs';
import { poolGroup } from './pool/cgroup.mjs';
import { sampleCapacityHost, sampleSlice } from './pool/index.mjs';
import { createWorkspaceManager } from './workspace.mjs';
import { registerWorktreeUser } from './worktree-use.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/**
 * @import {
 *   ExecutorOptions,
 *   ExecutorRuntime,
 *   ExecutorTimings,
 *   Isolation,
 * } from './types.d.ts'
 */

/**
 * The executor's timings, with the fence: the lease can run out `leaseTtlMs`
 * after the last renewal that went through was sent, and the agent must be gone
 * by then (the grace, the kill, one monitor tick). A renewal never takes longer
 * than a heartbeat period (the primary client times heartbeats out sooner) and
 * every tracked job is renewed at once, so one slow or failed renewal is
 * followed by another well before the fence.
 *
 * @param {ExecutorOptions} options - The executor's options
 * @returns {ExecutorTimings} Every timing, defaults filled in
 */
const resolveTimings = options => {
  const timings = {
    pollMs: options.pollMs ?? EXECUTOR_DEFAULTS.pollMs,
    heartbeatMs: options.heartbeatMs ?? EXECUTOR_DEFAULTS.heartbeatMs,
    monitorMs: options.monitorMs ?? EXECUTOR_DEFAULTS.monitorMs,
    cancelGraceMs: options.cancelGraceMs ?? EXECUTOR_DEFAULTS.cancelGraceMs,
    endGraceMs: options.endGraceMs ?? END_GRACE_MS,
    retryMs: options.retryMs ?? EXECUTOR_DEFAULTS.retryMs,
    accountCooldownMs:
      options.accountCooldownMs ?? EXECUTOR_DEFAULTS.accountCooldownMs,
  };
  // Older primaries only send an expiry on their own clock.
  /** @param {number} [duration] - Lease duration from the last successful reply
   * @returns {number} Time available before starting shutdown */
  const fenceAfterMs = duration => {
    const ttl =
      options.leaseTtlMs ??
      (typeof duration === 'number' &&
      Number.isSafeInteger(duration) &&
      duration <= LEASE_TTL_MS
        ? duration
        : EXECUTOR_DEFAULTS.leaseTtlMs);
    return Math.max(
      2 * timings.heartbeatMs,
      ttl - timings.cancelGraceMs - KILL_SLACK_MS - timings.monitorMs
    );
  };

  return { ...timings, fenceAfterMs };
};

/**
 * How jobs run as the agent user: as the options say, else as config.yaml's
 * `executor.agentUser` says.
 *
 * @param {ModuleContext['config']} config - The bootstrap config
 * @param {ExecutorOptions} options - The executor's options
 * @returns {Isolation | null} The agent launcher to use, or null to run jobs as
 * the daemon's user
 */
const resolveIsolation = (config, options) => {
  if (options.isolation) {
    return { ...options.isolation, user: null };
  }

  const { agentUser, agentSocket } = config.executor;

  return agentUser ? { socket: agentSocket, user: agentUser, uid: null } : null;
};

/**
 * The exec wrapper's command line by default: this install's CLI.
 *
 * @param {string} jobId - The job
 * @param {string} home - Vespiary's home
 * @returns {string[]} The command line
 */
const defaultWrapperArgv = (jobId, home) => [
  process.execPath,
  NO_DEBUG_SIGNAL,
  CLI_ENTRY,
  'exec-wrapper',
  '--job',
  jobId,
  '--home',
  home,
];

/**
 * Everything the executor's modules share.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {ExecutorOptions} options - The executor's options
 * @param {Pick<ExecutorRuntime, 'release'>} hooks - What the leasing loop does
 * when a job lets go of its slot
 * @returns {ExecutorRuntime} The runtime, with nothing tracked yet
 */
export const createRuntime = (ctx, options, { release }) => {
  const log = ctx.log.child({ component: 'executor' });
  const baseEnv = options.env ?? process.env;
  const isolation = resolveIsolation(ctx.config, options);
  const gitEnvironment = gitEnvironmentFrom(baseEnv);
  const jobs = heldJobs(ctx.paths.home);

  return {
    ctx,
    paths: ctx.paths,
    log,
    queue: getQueue(ctx),
    git: createGitGrants(ctx, options.git),
    usage: getUsage(ctx),
    baseEnv,
    getSlice: options.getSlice ?? poolGroup,
    sampleCapacityHost: options.sampleCapacityHost ?? sampleCapacityHost,
    diskSpace: options.diskSpace ?? diskSpace,
    sampleSlice: options.sampleSlice ?? sampleSlice,
    sampleJobActivity: options.sampleJobActivity ?? jobActivity,
    jobGroups: options.jobGroups ?? jobGroups,
    protectsWrappers: options.protectsWrappers ?? protectsWrappers,
    gitEnvironment,
    sourceTools: options.sourceTools ?? createSourceTools(),
    workspaces: createWorkspaceManager({
      paths: ctx.paths,
      env: gitEnvironment,
      log,
      isolated: isolation !== null,
      cloneState: cloneReports(ctx, log),
    }),
    detector: detectorOf(ctx) ?? createDetector({ env: baseEnv }),
    timings: resolveTimings(options),
    apiUrl: options.apiUrl,
    wrapperArgv: options.wrapperArgv ?? defaultWrapperArgv,
    isolation,
    isolated: isolation !== null,
    ...jobs,
    inflight: new Set(),
    flags: {
      running: false,
      ready: false,
      filling: false,
      readying: false,
      readyFailures: 0,
      readySkips: 0,
      notReady: null,
      launchFailures: 0,
      failedStarts: new Set(),
      launchTripped: null,
      agentUid: null,
      managerReported: false,
      jailBroken: null,
      systemd: null,
    },
    release,
  };
};

/**
 * The jobs the executor has in hand, whose worktrees the janitor leaves alone.
 *
 * @param {string} home - The daemon's home
 * @returns {Pick<ExecutorRuntime, 'tracked' | 'deferred'>} None yet
 */
const heldJobs = home => {
  /** @type {ExecutorRuntime['tracked']} */
  const tracked = new Map();
  /** @type {ExecutorRuntime['deferred']} */
  const deferred = new Map();
  registerWorktreeUser(home, id => tracked.has(id) || deferred.has(id));

  return { tracked, deferred };
};

/**
 * Makes `stop()` wait for work whose caller handles its failure.
 *
 * @template T
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {Promise<T>} promise - The work
 * @returns {Promise<T>} The same promise
 */
export const hold = (runtime, promise) => {
  runtime.inflight.add(promise);
  void (async () => {
    try {
      await promise;
    } catch {
      // Its own caller handles the failure.
    } finally {
      runtime.inflight.delete(promise);
    }
  })();

  return promise;
};

/**
 * Runs work in the background: `stop()` waits for it, and a failure is logged.
 *
 * @template T
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {Promise<T>} promise - The work
 * @returns {Promise<T>} The same promise
 */
export const track = (runtime, promise) => {
  hold(runtime, promise);
  void (async () => {
    try {
      await promise;
    } catch (error) {
      runtime.log.error({ err: error }, 'executor task failed');
    }
  })();

  return promise;
};

/**
 * Runs a step whose failure must not stop what follows: it is logged and
 * swallowed.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {{ what: string, jobId: string }} step - What the step does ("remove
 * the scratch directory"), for which job
 * @param {() => Promise<unknown>} fn - The step
 * @returns {Promise<void>}
 */
export const bestEffort = async (runtime, { what, jobId }, fn) => {
  try {
    await fn();
  } catch (error) {
    runtime.log.warn({ jobId, err: error }, `could not ${what}`);
  }
};
