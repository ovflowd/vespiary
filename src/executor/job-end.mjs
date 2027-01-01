/**
 * When a job that runs as the agent user has ended. Every job of that user can
 * write in the job's folder, so no file there can tell: `status.json` says how
 * the job ended, and only with the signature of its own wrapper
 * (`readStatus`), never that it did. It has ended once the control group the
 * agent launcher started its wrapper in has no process left. Until then the
 * daemon neither reads nor deletes what the job works in, and its slot stays
 * taken.
 *
 * Processes outside that group, such as containers, are not part of this. The
 * daemon never uses its own rights on what it finds in a job's folders.
 */
import { setTimeout as sleep } from 'node:timers/promises';

import { isProcessAlive } from '#core/proc.mjs';
import { currentUserName } from '#core/process.mjs';
import { shellJoin } from '#core/shell.mjs';

import { END_POLL, EXIT_SLACK_MS, KILLED_SLACK_MS } from './constants.mjs';
import { keepsPort, requestAgent } from './isolation.mjs';
import { AGENT_GROUP } from './job-group.mjs';
import { controlJob } from './pool/cgroup.mjs';
import { resumeMemoryJob } from './pool/pressure.mjs';
import { bestEffort } from './runtime.mjs';
import { alert } from './save-branch.mjs';
import { saveState } from './state.mjs';
import { signalStop } from './stop.mjs';

/** @import { ExecutorRuntime, PidInfo, TrackedJob } from './types.d.ts' */

/** Remembers which nodes jobs can listen on the daemon's port of. */
const PORT_NAMESPACE = 'executor.agent_port';

/**
 * Records which control group a job's wrapper is in, from the kernel, while
 * the wrapper still waits for the daemon.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {Pick<PidInfo, 'pid' | 'startTime'>} wrapper - The process that
 * answered
 * @returns {Promise<boolean>} False when it is in no unit of the launcher, or
 * in another job's
 */
export const recordWrapper = async (runtime, item, { pid, startTime }) => {
  const group = await runtime.jobGroups.groupOf(pid);
  // Read after the group: the pid was not reused in between.
  const same = await isProcessAlive(pid, startTime);
  const taken = runtime.tracked
    .values()
    .some(other => other !== item && other.state.wrapper?.group === group);
  if (!group || !AGENT_GROUP.test(group) || !same || taken) {
    return false;
  }

  item.state.wrapper = { pid, startTime, group };
  await saveState(runtime.paths, item);

  return true;
};

/**
 * Whether processes of the job still run. What cannot be read counts as
 * running.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {string} group - The job's control group
 * @returns {Promise<boolean>} True until the kernel says there are none
 */
const stillRuns = async (runtime, group) => {
  try {
    const runs = await runtime.jobGroups.groupRuns(group);

    return runs;
  } catch {
    return true;
  }
};

/**
 * Ends the job the way it can end itself: its wrapper reads the stop request,
 * and systemd stops the rest of the unit once the wrapper is gone. A job
 * frozen for memory cannot do either.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @returns {Promise<void>}
 */
const askToStop = async (runtime, item) => {
  if (item.state.memoryPausedAt !== undefined) {
    await bestEffort(runtime, { what: 'thaw the job', jobId: item.id }, () =>
      resumeMemoryJob(runtime, item)
    );
  }
  signalStop(runtime, item);
};

/**
 * Kills what is left of the job. The daemon may not signal the agent user's
 * processes, so the agent launcher does. The memory controller, where it is
 * installed, freezes them first: then they can neither start new ones nor stop
 * the launcher, and a kill still reaches them. Whatever survives has no token.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {string} group - Its control group
 * @returns {Promise<void>}
 */
const kill = async (runtime, item, group) => {
  const jobId = item.id;
  runtime.log.warn(
    { jobId, group },
    'processes of the job do not end: killing them'
  );
  const { tokenId } = item.state;
  if (tokenId) {
    await bestEffort(
      runtime,
      { what: 'revoke the job token', jobId },
      async () => {
        await runtime.ctx.services.tokens.revoke(tokenId);
        item.state.tokenId = null;
      }
    );
  }
  await bestEffort(runtime, { what: 'freeze the job', jobId }, () =>
    controlJob(runtime, item, ['freeze'])
  );
  const { isolation } = runtime;
  if (isolation) {
    await bestEffort(runtime, { what: 'kill the job', jobId }, () =>
      requestAgent(isolation.socket, { op: 'endJob', group })
    );
  }
};

/**
 * Tells the owner once that a job holds its slot, and what to do.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {string} group - Its control group
 * @returns {Promise<void>}
 */
const report = async (runtime, item, group) => {
  const unit = group.slice(group.lastIndexOf('/') + 1);
  const { nodeName } = runtime.ctx.config.cluster;
  runtime.log.error({ jobId: item.id, group }, 'the job cannot be ended');
  await alert(
    runtime,
    item.id,
    `Job ${item.id} does not end: some of its processes on ${nodeName} cannot be killed. Until they are gone, its work is not saved, its files stay and it keeps its slot. Other jobs go on. On that machine, run: sudo systemctl kill --signal=KILL '${unit}'. If that does not help, restart the machine. Vespiary then finishes the job by itself.`,
    'security'
  );
};

/**
 * Tells the owner when a status without the signature of the job's wrapper was
 * there: it did not count, but another job tried.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job, whose status was read
 * @returns {Promise<void>}
 */
export const reportForged = async (runtime, item) => {
  if (item.forged) {
    await alert(
      runtime,
      item.id,
      `Job ${item.id}: something other than its own wrapper wrote a result for it, which does not count. Another job on that node may have done it.`,
      'security'
    );
  }
};

/**
 * Raises an alert about this node.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {string} kind - The alert's kind
 * @param {string} text - What is wrong and what to do
 * @returns {Promise<void>}
 */
const alertNode = async ({ ctx, log }, kind, text) => {
  log.error(text);
  try {
    await ctx.services.eventsLog.append('alert', {
      subject: { kind: 'node', id: ctx.nodeId },
      data: { level: 'error', kind, text },
    });
  } catch (error) {
    log.warn({ err: error }, 'could not raise alert');
  }
};

/**
 * Renews the agent unit, which only root can. The command writes the daemon's
 * unit too, so it names all the daemon runs with. The installer leaves a
 * running daemon alone when that unit stays the same.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {string} The shell command
 */
export const renewUnits = ({ ctx, paths }) => {
  const { configFile } = ctx.config;
  const user = currentUserName();
  const install = shellJoin([
    'vespiary',
    'install',
    'service',
    '--systemd-system',
    ...(user ? ['--user', user] : []),
    '--home',
    paths.home,
    ...(configFile === paths.config ? [] : ['--config', configFile]),
  ]);

  return `${install} && systemctl restart vespiary`;
};

/**
 * Tells the owner once that jobs can listen on the daemon's port, however often
 * it starts, and once when they no longer can.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Promise<void>}
 */
const reportPort = async runtime => {
  const { ctx, isolation } = runtime;
  const { cluster, listen } = ctx.config;
  const url = ctx.url();
  // On `::` the daemon has the port at every address itself, and no unit has a
  // rule for a random one.
  if (!isolation || !url || listen.host === '::' || listen.port === 0) {
    return;
  }

  const kept = await keepsPort(isolation.socket, url);
  if (kept === null) {
    return;
  }

  const node = cluster.nodeName;
  const { hostname, port: named } = new URL(url);
  // A URL leaves out HTTP's own port.
  const port = named || '80';
  const host = `${hostname}:${port}`;
  const data = kept
    ? {
        level: 'info',
        kind: 'agent_port_closed',
        text: `New jobs on ${node} can no longer listen on the dashboard's port. A job that already listens there keeps the port until it ends. Docker for jobs was not checked.`,
      }
    : {
        level: 'error',
        kind: 'agent_port',
        text: [
          `Jobs on ${node} can listen on the dashboard's port at other addresses of that machine. Avoid http://localhost:${port} on that machine.`,
          `Use an HTTPS reverse proxy that forwards to ${host}, or connect from another machine that runs no jobs through an SSH tunnel (ssh -L ${port}:${host} ${node}, using the node's SSH hostname).`,
          `Ubuntu 24.04 ships systemd without BPF support for this rule. On these hosts, use the tunnel or proxy.`,
          `On hosts where systemd supports SocketBindDeny=, you can refresh the installed rule. Run there as root: ${renewUnits(runtime)}.`,
          `The alert closes once new jobs are kept from the port. A job that already listens there keeps the port until it ends. Check listeners as root (ss -ltnp 'sport = :${port}', where ${host} is the daemon's own) before using localhost on that machine again.`,
        ].join(' '),
      };
  const { eventsLog, kv } = ctx.services;
  await kv.transaction(async () => {
    const changed = await kv.compareAndSet(
      PORT_NAMESPACE,
      ctx.nodeId,
      kept ? true : undefined,
      kept ? undefined : true
    );
    if (changed) {
      const subject = { kind: 'node', id: ctx.nodeId };
      await eventsLog.append('alert', { subject, data });
    }
  });
};

/**
 * Tells the owner at each start that the installed agent unit is from an
 * earlier release, which only a start with a new one ends. Else it looks
 * whether that unit keeps jobs from the daemon's port.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Promise<void>}
 */
export const reportOldUnit = async runtime => {
  if (!runtime.isolated) {
    return;
  }

  const current = await runtime.protectsWrappers();
  if (current !== false) {
    await reportPort(runtime);
    return;
  }

  await alertNode(
    runtime,
    'agent_unit',
    `The agent unit on ${runtime.ctx.config.cluster.nodeName} is from Vespiary 0.3.0-rc.5 or earlier, which protects the jobs on that node less well from each other. Updating the package alone does not renew it. Run there as root: ${renewUnits(runtime)}. If you manage the unit files yourself, renew vespiary-agent@.service instead and restart Vespiary. This alert closes at that restart, not before.`
  );
};

/**
 * Tells the owner once when the agent user runs a service manager nobody set
 * up.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Promise<void>}
 */
export const reportManager = async runtime => {
  const { flags, isolation, jobGroups } = runtime;
  if (flags.managerReported || flags.agentUid === null) {
    return;
  }

  const unexpected = await jobGroups.unexpectedManager(flags.agentUid);
  if (!unexpected) {
    return;
  }

  flags.managerReported = true;
  const user = isolation?.user ?? `uid ${flags.agentUid}`;
  await alertNode(
    runtime,
    'security',
    `The agent user (${user}) runs processes outside its jobs, under a service manager of its own. Nobody set up Docker for jobs here, and these processes do not end with a job. Look at them with: ps -fu ${flags.agentUid}. If you did not start them, run: sudo loginctl disable-linger ${flags.agentUid} && sudo loginctl terminate-user ${flags.agentUid}`
  );
};

/**
 * Waits until nothing of an isolated job runs any more, and sees to it: it
 * asks first, then kills, then tells the owner and keeps trying. Jobs without
 * a recorded control group have only their status and pids, as before.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job, which wrote its status, lost its wrapper
 * or was stopped
 * @returns {Promise<boolean>} False when the daemon stops first: the next start
 * goes on
 */
export const waitForEnd = async (runtime, item) => {
  const { wrapper } = item.state;
  if (!wrapper) {
    return true;
  }

  const { group } = wrapper;
  const { endGraceMs } = runtime.timings;
  const since = performance.now();
  let killAt = endGraceMs;
  /** @type {number | undefined} */
  let reportAt;
  // Until it is killed, its login is kept current like that of any other job.
  item.ending = true;
  let runs = await stillRuns(runtime, group);
  for (let pause = END_POLL.firstMs; runs; pause *= 2) {
    if (!runtime.flags.running) {
      return false;
    }

    const waited = performance.now() - since;
    if (waited >= killAt) {
      item.ending = false;
      await kill(runtime, item, group);
      const killed = performance.now() - since;
      killAt = killed + endGraceMs;
      reportAt ??= killed + KILLED_SLACK_MS;
      pause = END_POLL.firstMs;
    } else if (!reportAt && (item.stopping || waited >= EXIT_SLACK_MS)) {
      await askToStop(runtime, item);
    }
    if (reportAt && waited >= reportAt) {
      await report(runtime, item, group);
      reportAt = Infinity;
    }

    await sleep(Math.min(pause, END_POLL.maxMs));
    runs = await stillRuns(runtime, group);
  }

  item.ending = false;
  await reportManager(runtime);

  return true;
};

/** Claim the transition synchronously so only one caller handles the result.
 * @param {ExecutorRuntime} runtime - Executor runtime
 * @param {TrackedJob} item - Active job
 * @returns {Promise<boolean>|null} Null if another caller already owns it
 */
export const beginFinishing = (runtime, item) => {
  if (item.finishing) {
    return null;
  }
  item.finishing = true;
  return waitForEnd(runtime, item);
};
