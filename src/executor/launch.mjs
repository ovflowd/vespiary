import { randomBytes, randomUUID } from 'node:crypto';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { USAGE_SETTLEMENT_FEATURE } from '#cluster/constants.mjs';
import { writeFileAtomic, writeJsonAtomic } from '#core/atomic-write.mjs';
import { hasErrorCode, unavailable } from '#core/errors.mjs';

import { cleanup, failPreparation } from './cleanup.mjs';
import {
  LAUNCH_FILE,
  PID_WAIT,
  STOP_FILE,
  WRAPPER_LOG_FILE,
} from './constants.mjs';
import { configured, supportedProperties } from './controls.mjs';
import { recordWrapper, beginFinishing } from './job-end.mjs';
import { newTrackedJob, readPid, resetAttempt } from './job-files.mjs';
import { noteFailedStart } from './launch-breaker.mjs';
import {
  askToLaunch,
  LaunchBlocked,
  LauncherAway,
} from './launcher-health.mjs';
import { launchWrapper, systemdAvailable } from './launcher.mjs';
import { jobCpu } from './limits.mjs';
import { limitsInForce } from './node-limits.mjs';
import {
  POOL_SLICE,
  startIsolatedLimits,
  userLimits,
  recordIsolatedLimits,
} from './pool/cgroup.mjs';
import { prepare } from './prepare.mjs';
import { assertServer } from './provider-server.mjs';
import { watchResources } from './resource-events.mjs';
import { freshState, saveState } from './state.mjs';
import { signalStop, stopJob } from './stop.mjs';
import { reclaiming } from './worktree-use.mjs';

/** @import { Settings } from '#config/types.d.ts' */
/**
 * @import {
 *   AgentReply,
 *   ExecJob,
 *   ExecutorRuntime,
 *   JobLimits,
 *   JobStatus,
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
 * @param {ReturnType<typeof jobCpu>} cpu - Capped CPU settings
 * @returns {Promise<PidInfo>} The wrapper's pid
 */
const startIsolated = async (runtime, item, env, cpu) => {
  const { flags } = runtime;
  const stopFile = join(runtime.paths.job(item.id).dir, STOP_FILE);
  const { memoryCeiling, memoryEstimate } = item.state.job;
  const limited = runtime.poolGroup?.broker && memoryCeiling && memoryEstimate;
  /**
   * Finish what must be in place before the agent launches.
   * @param {AgentReply} agent - Waiting wrapper
   * @returns {Promise<string | undefined>} The key it signs its status with
   */
  const beforeStart = async agent => {
    if (agent.problem) {
      throw new LaunchBlocked(
        `the job's wrapper cannot start on this node: ${agent.problem}. \`vespiary doctor\` there says what to fix`
      );
    }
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
    await recordIsolatedLimits(runtime, item, cpu);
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
  const cpu = jobCpu(
    settings,
    item.state.job.metadata.cpu,
    availableParallelism(),
    item.state.job.reservedCores
  );
  if (launcher === 'isolated') {
    return startIsolated(runtime, item, env, cpu);
  }

  const { memoryCeiling, memoryEstimate } = item.state.job;
  const limits = {
    ...settings,
    ...cpu,
    memoryMax: memoryCeiling ? String(memoryCeiling) : settings.memoryMax,
  };
  const files = runtime.paths.job(item.id);
  /** @type {string[]} */
  let properties = [];
  if (launcher === 'systemd') {
    properties = await supportedProperties(env, limits);
  }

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

  const pid = await waitForPid(runtime, item, started.pid);
  item.limits = await userLimits(item, pid, cpu, configured(limits));
  return pid;
};

/**
 * Starts its wrapper, unless it was stopped meanwhile.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {PreparedJob} prepared - Launch inputs
 * @returns {Promise<PreparedJob | null>} What was prepared, or null when the
 * job stopped before it started
 */
const startPrepared = async (runtime, item, prepared) => {
  const executor = await runtime.ctx.services.settings.get('executor');
  const { limits } = await limitsInForce(runtime.ctx);
  const launcher = await chooseLauncher(runtime, executor, prepared.env);
  const { queue } = runtime;
  const { job, attempt } = item.state;
  const replacedUsageAttempt =
    job.restart &&
    job.agent &&
    'remote' in queue &&
    queue.supports(USAGE_SETTLEMENT_FEATURE);
  if (
    !item.stopping &&
    (item.finishing || job.kind === 'review' || replacedUsageAttempt)
  ) {
    // A review must clear Stop before its wrapper can run. Register remote
    // replacements here too so settlement can verify the new attempt.
    await queue.markRunning(item.id, item.token, {
      ...(job.agent && { attempt }),
      branch: prepared.workspace.branch,
    });
  }
  // Check for a stop after the last await in preparation. The pool releases
  // a stopped preparation's CPU reservation before cleanup finishes.
  if (!item.stopping) {
    await assertServer(runtime, job.provider);
  }
  if (item.stopping) {
    runtime.log.info(
      { jobId: item.id, reason: item.stopping },
      'job stopped before it started'
    );
    await cleanup(runtime, item);

    return null;
  }

  item.state.launcher = launcher;
  item.state.phase = 'launched';
  item.state.launchedAt = runtime.ctx.clock.now();
  if (launcher === 'isolated') {
    item.state.statusKey = randomBytes(32).toString('hex');
  }
  await saveState(runtime.paths, item);
  item.pid = await startWrapper(runtime, item, {
    launcher,
    limits,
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
      // Said at the start, so a job that never ends still names outside code.
      ...(prepared.acp && { acp: prepared.acp }),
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
 * Whether how this node is set up stopped a launch, or its wrapper did not
 * start. A launcher that is away stops the node's leasing by itself.
 *
 * @param {TrackedJob} item - The job
 * @param {unknown} error - What stopped it
 * @returns {boolean} True when it counts against the node
 */
const failedToStart = (item, error) =>
  !item.stopping &&
  (error instanceof LaunchBlocked ||
    (item.state.phase === 'launched' && !(error instanceof LauncherAway)));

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
    // The janitor may still be deleting folders in this job's worktree.
    await reclaiming(job.id);
    await assertServer(runtime, job.provider);
    const inputs = await prepare(runtime, item);
    prepared = await startPrepared(runtime, item, inputs);
  } catch (error) {
    if (failedToStart(item, error)) {
      // Before the slot frees up, so that no further job is leased into it.
      const { message } = /** @type {Error} */ (error);
      const own = error instanceof LaunchBlocked ? undefined : item.id;
      await noteFailedStart(runtime, message, own);
    }
    const ending = beginFinishing(runtime, item);
    if (!ending) {
      return;
    }

    const ended = await ending;
    if (ended) {
      await failPreparation(runtime, item, error);
    }

    return;
  }

  if (prepared) {
    await markStarted(runtime, item, prepared);
  }
};

/** Start another wrapper under the original lease, deadline and login.
 * @param {ExecutorRuntime} runtime - Worker
 * @param {TrackedJob} item - Ended wrapper, still holding its slot
 * @param {string[]} args - Validated provider continuation
 * @param {JobStatus} [prior] - Recheck a clean merge before asking for help
 */
export async function resumeWork(runtime, item, args, prior) {
  const { state, continuation } = item;
  const { workspace, job } = state;
  if (!continuation || !workspace?.baseUpdate) {
    throw unavailable('Missing continuation for the updated checkout');
  }
  const { spec, env } = continuation;
  const files = runtime.paths.job(item.id);
  const permissions = runtime.isolated ? { mode: 0o640 } : {};
  item.resourceWatch?.abort();
  item.pid = null;
  item.quiet = undefined;
  item.lastUsage = undefined;
  item.nextStatusAt = undefined;
  state.wrapper = undefined;
  state.attempt = randomUUID();
  state.phase = 'preparing';
  delete state.refreshing;
  state.previousReport = prior?.resultText;
  state.usageRecorded = false;
  await saveState(runtime.paths, item);
  await resetAttempt(runtime.paths, job);
  await writeFileAtomic(
    files.prompt,
    `${workspace.baseUpdate}\nFinish the original task and preserve its required final report.\n`,
    permissions
  );
  await writeJsonAtomic(
    join(files.dir, LAUNCH_FILE),
    {
      ...spec,
      gate: spec.gate && {
        ...spec.gate,
        firstFix: spec.gate.firstFix && {
          ...spec.gate.firstFix,
          base: workspace.baseCommit ?? undefined,
        },
        recheck: prior?.sessionId ?? undefined,
      },
      attempt: state.attempt,
      args,
      setup: null,
      pendingMerge: workspace.pendingMerge,
    },
    permissions
  );
  state.guard = await runtime.workspaces.snapshot(workspace.commonDir);
  const prepared = await startPrepared(runtime, item, {
    env,
    workspace,
    account: null,
  });
  if (prepared) {
    await markStarted(runtime, item, prepared);
    item.finishing = false;
  }
}
