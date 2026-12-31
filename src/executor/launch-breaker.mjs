/**
 * Stops a node from leasing once jobs fail to start on it one after another,
 * so that they wait for another node or a fix instead of using up attempts.
 * It gets ready again by itself once the probe passes.
 */
import { scrubText } from '#core/scrub.mjs';

import {
  FAILURE_TAIL,
  LAUNCH_FAILURE_LIMIT,
  READY_BACKOFF_MAX_TICKS,
} from './constants.mjs';
import { failureLog } from './failure.mjs';
import { readPidFile } from './job-files.mjs';

/** @import { ExecutorRuntime, JobStatus, TrackedJob } from './types.d.ts' */

/**
 * What each node in this process last said, for its heartbeats: why it leases
 * nothing, or an empty text where jobs start. @type {Map<string, string>}
 */
const problems = new Map();

/**
 * @param {string} nodeId - The node
 * @returns {string | undefined} The problem, an empty text where jobs start,
 * or undefined while nobody has tried yet
 */
export const startProblemOf = nodeId => problems.get(nodeId);

/** Ended jobs already counted: finishing one can take several tries.
 * @type {WeakSet<TrackedJob>} */
const counted = new WeakSet();

/**
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {{ level: string, kind: string, text: string }} data - The alert
 * @returns {Promise<void>}
 */
const tell = async ({ ctx, log }, data) => {
  log[data.level === 'info' ? 'info' : 'error'](data.text);
  try {
    await ctx.services.eventsLog.append('alert', {
      subject: { kind: 'node', id: ctx.nodeId },
      data,
    });
  } catch (error) {
    log.warn({ err: error }, 'could not raise an alert');
  }
};

/**
 * Tells the owner once that the node leases nothing.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {string} why - What stops it
 * @returns {Promise<void>}
 */
export const reportBlocked = async (runtime, why) => {
  const { nodeId, config } = runtime.ctx;
  if (problems.get(nodeId)) {
    return;
  }

  problems.set(nodeId, why);
  await tell(runtime, {
    level: 'error',
    kind: 'executor.launch',
    text: `No jobs start on ${config.cluster.nodeName}: ${why}. Fix that there; \`vespiary doctor\` checks it. The node tries again by itself, at growing pauses, and leases jobs once its check passes.`,
  });
};

/**
 * Notes that jobs start, and tells the owner who was told otherwise.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Promise<void>}
 */
export const reportStarts = async runtime => {
  const { nodeId, config } = runtime.ctx;
  const before = problems.get(nodeId);
  problems.set(nodeId, '');
  if (before) {
    await tell(runtime, {
      level: 'info',
      kind: 'executor.launch_works',
      text: `Jobs start again on ${config.cluster.nodeName}`,
    });
  }
};

/**
 * Counts a job that could not start. At the limit the node stops leasing, for
 * longer after each further one. One job's retries count once, as the fault can
 * be its own.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {string} reason - Why it did not start
 * @param {string} [jobId] - The job, none where the node's setup stopped it
 * @returns {Promise<void>}
 */
export const noteFailedStart = async (runtime, reason, jobId) => {
  const { flags } = runtime;
  if (!jobId || !flags.failedStarts.has(jobId)) {
    flags.launchFailures += 1;
  }
  if (jobId) {
    flags.failedStarts.add(jobId);
  }
  const count = flags.launchFailures;
  if (count < LAUNCH_FAILURE_LIMIT) {
    return;
  }

  const why = scrubText(reason, FAILURE_TAIL.chars);
  const notReady = `${count} jobs in a row could not start, the last one: ${why}`;
  Object.assign(flags, {
    ready: false,
    launchTripped: why,
    notReady,
    readySkips: Math.min(2 ** count, READY_BACKOFF_MAX_TICKS) - 1,
  });
  await reportBlocked(runtime, notReady);
};

/**
 * Notes a job that did start, which ends the count.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Promise<void>}
 */
export const noteStart = async runtime => {
  // Jobs that started before the node stopped leasing prove nothing.
  if (!runtime.flags.ready) {
    return;
  }

  runtime.flags.launchFailures = 0;
  runtime.flags.failedStarts.clear();
  await reportStarts(runtime);
};

/**
 * Tells from how a wrapper ended whether its job started: it wrote a status or
 * at least its pid file, or its agent was seen to run.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job, whose wrapper ended
 * @param {JobStatus | null} status - Its status, if it left one
 * @returns {Promise<void>}
 */
export const noteWrapperEnd = async (runtime, item, status) => {
  if (counted.has(item)) {
    return;
  }
  counted.add(item);
  if (status || item.pid?.agentPid) {
    await noteStart(runtime);

    return;
  }
  if (item.stopping || item.endedByRestart || item.statusProblem) {
    return;
  }

  const pid = await readPidFile(runtime.paths, item);
  if (pid) {
    await noteStart(runtime);

    return;
  }

  const { text } = await failureLog(runtime.paths.job(item.id), null);
  const line = scrubText(text, Infinity, item.token).trim().split('\n').at(-1);
  await noteFailedStart(
    runtime,
    line || 'the process of a job ended before it did anything',
    item.id
  );
};
