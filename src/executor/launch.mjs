import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { USAGE_SETTLEMENT_FEATURE } from '#cluster/constants.mjs';
import { hasErrorCode, unavailable } from '#core/errors.mjs';
import { writeFileAtomic } from '#core/fs.mjs';

import { cleanup, failPreparation } from './cleanup.mjs';
import { PID_WAIT, STOP_FILE, WRAPPER_LOG_FILE } from './constants.mjs';
import { configured, installed, supportedProperties } from './controls.mjs';
import { recordWrapper, waitForEnd } from './job-end.mjs';
import { newTrackedJob, readPid } from './job-files.mjs';
import { askToLaunch } from './launcher-health.mjs';
import { launchWrapper, systemdAvailable } from './launcher.mjs';
import { POOL_SLICE, startIsolatedLimits } from './pool-cgroup.mjs';
import { prepare } from './prepare.mjs';
import { assertServer } from './provider-server.mjs';
import { watchResources } from './resource-events.mjs';
import { freshState, saveState } from './state.mjs';
import { signalStop, stopJob } from './stop.mjs';

/** @import { Settings } from '#config/types.d.ts' */
/**
 * @import {
 *   ExecJob,
 *   ExecutorRuntime,
 *   JobLimits,
 *   LauncherKind,
 *   PidInfo,
 *   PreparedJob,
 *   TrackedJob,
 * } from './types.d.ts'
 */

/**
 * How this node starts wrappers: through the agent launcher when isolated, else
 * as `executor.launcher` says, falling back to detached when no user service
 * manager is reachable.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {Settings['executor']} executor - Launch settings
 * @param {Record<string, string>} env - The wrapper's environment (systemd-run
 * needs its runtime directory)
 * @returns {Promise<LauncherKind>} The launcher
 */
const chooseLauncher = async (runtime, executor, env) => {
  if (runtime.isolated) {
    return 'isolated';
  }

  if (executor.launcher === 'detached') {
    return 'detached';
  }

  if (runtime.flags.systemd === null) {
    runtime.flags.systemd = await systemdAvailable(env);
  }

  const { systemd } = runtime.flags;
  if (executor.launcher === 'systemd' && !systemd) {
    runtime.log.warn(
      'executor.launcher is systemd but no user service manager is reachable; launching detached'
    );
  }

  return systemd ? 'systemd' : 'detached';
};

/**
 * The wrapper's pid: the detached launcher knows it at once, under systemd the
 * wrapper reports it through its pidfile.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {number | null} pid - The pid the launcher reported, if any
 * @returns {Promise<PidInfo | null>} The pidfile once it names the wrapper,
 * else what the launcher reported
 */
const waitForPid = async (runtime, item, pid) => {
  for (let tries = 0; tries < PID_WAIT.tries; tries += 1) {
    const info = await readPid(runtime.paths, item);
    if (info && (pid === null || info.pid === pid)) {
      return info;
    }

    await sleep(PID_WAIT.intervalMs);
  }

  return pid === null ? null : { pid, startTime: null };
};

/**
 * Asks the agent launcher to start the wrapper as the agent user. The wrapper
 * answers and waits: only once the daemon knows its user and control group and
 * installed its limits may it run anything of the job. Without a reply it may
 * still have started: a stop request keeps it from running next to a retry.
 * Where the launcher then answers nothing at all, the node stops leasing and
 * the job goes back without an attempt.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {Record<string, string>} env - The wrapper's environment
 * @returns {Promise<PidInfo>} The wrapper's pid
 */
const startIsolated = async (runtime, item, env) => {
  const { flags } = runtime;
  const stopFile = join(runtime.paths.job(item.id).dir, STOP_FILE);
  const { memoryCeiling, memoryEstimate } = item.state.job;
  const limited = runtime.poolGroup?.broker && memoryCeiling && memoryEstimate;
  /**
   * Finish what must be in place before the agent launches.
   * @param {import('./types.d.ts').AgentReply} agent - Waiting wrapper
   * @returns {Promise<string | undefined>} The key it signs its status with
   */
  const beforeStart = async agent => {
    if (agent.uid !== flags.agentUid) {
      flags.ready = false;
      throw unavailable(
        `the agent launcher ran the job as uid ${agent.uid}, not ${flags.agentUid}`
      );
    }
    const recorded = await recordWrapper(runtime, item, agent);
    if (!recorded) {
      throw unavailable(
        "cannot tell which processes would be the job's: the launcher did not start its wrapper in a vespiary-agent@.service unit of its own"
      );
    }
    if (!limited) {
      return item.state.statusKey;
    }
    const enforced = await startIsolatedLimits(
      runtime,
      agent.pid,
      memoryCeiling,
      memoryEstimate
    );
    if (!enforced || item.stopping) {
      throw unavailable(
        'isolated job stopped before its memory controls were installed'
      );
    }
    if (item.limits) {
      item.limits.memoryMax = memoryCeiling;
    }

    return item.state.statusKey;
  };
  let reply;
  try {
    reply = await askToLaunch(
      runtime,
      { op: 'launch', jobId: item.id, env, holdForMemory: true },
      beforeStart
    );
  } catch (error) {
    await writeFileAtomic(stopFile, 'no reply\n');
    throw error;
  }

  return {
    pid: reply.pid,
    startTime: reply.startTime,
    attempt: item.state.attempt,
  };
};

/**
 * Starts the job's wrapper.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {{ launcher: LauncherKind, limits:JobLimits,
 * env: Record<string, string> }} start - The launcher, limits and environment
 * @returns {Promise<PidInfo | null>} The wrapper's pid, or null when it never
 * reported one
 */
const startWrapper = async (
  runtime,
  item,
  { launcher, limits: settings, env }
) => {
  if (launcher === 'isolated') {
    const actual = await installed();
    item.limits = {
      ...(actual ?? { memoryMax: null, tasksMax: null, cpuQuota: null }),
      state: actual ? 'enforced' : 'unknown',
      detached: false,
    };
    return startIsolated(runtime, item, env);
  }

  const { memoryCeiling, memoryEstimate } = item.state.job;
  const limits = memoryCeiling
    ? { ...settings, memoryMax: String(memoryCeiling) }
    : settings;
  const files = runtime.paths.job(item.id);
  /** @type {string[]} */
  let properties = [];
  if (launcher === 'systemd') {
    properties = await supportedProperties(env, limits);
  }
  const requested = configured(limits);
  item.limits =
    launcher === 'detached' ||
    !properties.some(property => !property.startsWith('OOMPolicy='))
      ? { ...requested, state: 'configured', detached: launcher === 'detached' }
      : {
          memoryMax: properties.includes(`MemoryMax=${limits.memoryMax}`)
            ? requested.memoryMax
            : null,
          tasksMax: properties.includes(`TasksMax=${limits.tasksMax}`)
            ? requested.tasksMax
            : null,
          cpuQuota: properties.includes(`CPUQuota=${limits.cpuQuota}`)
            ? requested.cpuQuota
            : null,
          state: 'enforced',
          detached: false,
        };
  const started = await launchWrapper({
    properties,
    slice: runtime.poolGroup?.path ? POOL_SLICE : undefined,
    memoryHigh: memoryEstimate,
    attempt: item.state.attempt,
    limits,
    jobId: item.id,
    argv: runtime.wrapperArgv(item.id, runtime.paths.home),
    env,
    cwd: files.dir,
    logFile: join(files.dir, WRAPPER_LOG_FILE),
    launcher,
  });

  return waitForPid(runtime, item, started.pid);
};

/**
 * Prepares the job and starts its wrapper, unless it was stopped meanwhile.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @returns {Promise<PreparedJob | null>} What was prepared, or null when the
 * job stopped before it started
 */
const prepareAndStart = async (runtime, item) => {
  await assertServer(runtime, item.state.job.provider);
  const prepared = await prepare(runtime, item);
  const executor = await runtime.ctx.services.settings.get('executor');
  const launcher = await chooseLauncher(runtime, executor, prepared.env);
  const { queue } = runtime;
  const { job, attempt } = item.state;
  const replacedUsageAttempt =
    job.restart &&
    job.agent &&
    'remote' in queue &&
    queue.supports(USAGE_SETTLEMENT_FEATURE);
  if (!item.stopping && (job.kind === 'review' || replacedUsageAttempt)) {
    // A review must clear Stop before its wrapper can run. Register remote
    // replacements here too so settlement can verify the new attempt.
    await queue.markRunning(item.id, item.token, {
      ...(job.agent && { attempt }),
      branch: prepared.workspace.branch,
    });
  }
  if (item.stopping) {
    runtime.log.info(
      { jobId: item.id, reason: item.stopping },
      'job stopped before it started'
    );
    await cleanup(runtime, item);

    return null;
  }

  // Preparing takes long enough for the server to change.
  await assertServer(runtime, job.provider);
  item.state.launcher = launcher;
  item.state.phase = 'launched';
  item.state.launchedAt = runtime.ctx.clock.now();
  if (launcher === 'isolated') {
    item.state.statusKey = randomBytes(32).toString('hex');
  }
  await saveState(runtime.paths, item);
  item.pid = await startWrapper(runtime, item, {
    launcher,
    limits: executor.limits,
    env: prepared.env,
  });
  await watchResources(item);

  return prepared;
};

/**
 * Records that the job runs. A lost lease stops it; any other failure leaves it
 * running and monitored.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {PreparedJob} prepared - Its account and workspace
 * @returns {Promise<void>}
 */
const markStarted = async (runtime, item, prepared) => {
  const { job, launcher } = item.state;
  try {
    if (item.stopping) {
      signalStop(runtime, item);
    }

    await runtime.queue.markRunning(item.id, item.token, {
      usedAccountId: item.state.accountId,
      usedAccountLabel: item.state.accountLabel,
      ...(job.agent && { attempt: item.state.attempt }),
      pid: item.pid?.pid ?? null,
      branch: prepared.workspace.branch,
      limits: item.limits,
    });

    if (prepared.account) {
      await runtime.ctx.services.accounts.markUsed(prepared.account.id);
    }

    runtime.log.info(
      { jobId: item.id, provider: job.provider, launcher, pid: item.pid?.pid },
      'job started'
    );
  } catch (error) {
    if (hasErrorCode(error, 'E_CONFLICT')) {
      stopJob(runtime, item, item.stopping ?? 'lost');
    } else {
      runtime.log.warn(
        { jobId: item.id, err: error },
        'job started, but recording it failed; monitoring it anyway'
      );
    }
  }
};

/**
 * Runs a newly leased job: tracks it, prepares it, starts its wrapper and
 * records that it runs. A failure before the wrapper starts fails the lease.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {ExecJob} job - The leased job
 * @returns {Promise<void>}
 */
export const launch = async (runtime, job) => {
  const item = newTrackedJob(runtime.ctx.clock, job, freshState(job));
  runtime.tracked.set(job.id, item);
  let prepared;
  try {
    prepared = await prepareAndStart(runtime, item);
  } catch (error) {
    if (item.finishing) {
      // Stopped meanwhile: the monitor already ends it.
      return;
    }

    item.finishing = true;
    const ended = await waitForEnd(runtime, item);
    if (ended) {
      await failPreparation(runtime, item, error);
    }

    return;
  }

  if (prepared) {
    await markStarted(runtime, item, prepared);
  }
};
