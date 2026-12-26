import { readFile } from 'node:fs/promises';

import { cgroupUsage } from '#core/cgroup-stats.mjs';
import { systemConstants } from '#core/proc.mjs';
import { listProcesses, processTree } from '#core/process-tree.mjs';

/** @import { JobActivity, ProcStat, TrackedJob } from './types.d.ts' */

const JOB_ID_PREFIX = 'VESPIARY_JOB_ID=';

/**
 * Whether a launcher gives each job a control group, which holds every
 * process of the job wherever it went.
 *
 * @param {TrackedJob['state']['launcher']} launcher - The job's launcher
 * @returns {boolean} True for one that does
 */
export const grouped = launcher =>
  launcher === 'systemd' || launcher === 'isolated';

/**
 * Lists the host's processes once, and only when first asked.
 *
 * @returns {() => Promise<ProcStat[]>} Returns every process
 */
export const lazyProcesses = () => {
  /** @type {Promise<ProcStat[]> | undefined} */
  let listed;

  return () => {
    listed ??= listProcesses();

    return listed;
  };
};

/** Who carries which job's id, for each list of the host's processes. */
const carriers = new WeakMap();

/**
 * The job a process was started for: every process an agent starts inherits
 * the job's id, also one that left the agent's process tree.
 *
 * @param {number} pid - The process
 * @returns {Promise<string | null>} The job's id, or null for a process of
 * another user, one that is gone or one of no job
 */
const jobOf = async pid => {
  const text = await readFile(`/proc/${pid}/environ`, 'utf8').catch(() => '');
  const entry = text.split('\0').find(pair => pair.startsWith(JOB_ID_PREFIX));

  return entry ? entry.slice(JOB_ID_PREFIX.length) : null;
};

/**
 * @param {ProcStat[]} listed - Every process on the host
 * @returns {Promise<Map<string | null, ProcStat[]>>} Them by the job whose id
 * they carry
 */
const byJob = async listed => {
  const jobs = await Promise.all(listed.map(stat => jobOf(stat.pid)));

  return Map.groupBy(listed, (_, index) => jobs[index]);
};

/**
 * The processes that carry a job's id and started no earlier than the job's
 * own first process: an earlier attempt's are not this attempt's. The host's
 * processes are read once for all jobs of a pass.
 *
 * @param {ProcStat[]} listed - Every process on the host
 * @param {Partial<Pick<TrackedJob, 'id' | 'pid'>>} item - The job, or nothing
 * for one whose control group holds its processes
 * @returns {Promise<ProcStat[]>} Those processes
 */
export const carrying = async (listed, { id, pid }) => {
  if (!id) {
    return [];
  }
  if (!carriers.has(listed)) {
    carriers.set(listed, byJob(listed));
  }
  /** @type {Map<string | null, ProcStat[]>} */
  const jobs = await carriers.get(listed);
  const start = pid?.startTime;
  const since = Number.isSafeInteger(start) ? Number(start) : 0;

  return (jobs.get(id) ?? []).filter(stat => stat.startTime >= since);
};

/**
 * The bytes a process read and wrote, files and sockets alike.
 *
 * @param {number} pid - The process
 * @returns {Promise<number | null>} Both together, or null for a process of
 * another user or one that is gone
 */
const ioBytes = async pid => {
  const text = await readFile(`/proc/${pid}/io`, 'utf8').catch(() => null);
  const read = /^rchar: (\d+)$/m.exec(text ?? '');
  const written = /^wchar: (\d+)$/m.exec(text ?? '');

  return read && written ? Number(read[1]) + Number(written[1]) : null;
};

/**
 * What the processes of a job did so far: the processor time of its control
 * group or, without one, of its process tree and of the processes that carry
 * its id, and the bytes those moved.
 * The tree's time includes that of children which ended and were waited for:
 * a build or a test run made of short processes computes in those. The bytes
 * leave out the wrapper's own: it reads its files again and again while the
 * agent does nothing, and what it copies of the agent's output the agent wrote.
 *
 * @param {TrackedJob} item - The job
 * @param {() => Promise<ProcStat[]>} processes - Every process on the host
 * @returns {Promise<JobActivity>} Each figure, or null where nobody can tell
 */
export const jobActivity = async (item, processes) => {
  const { launcher, wrapper } = item.state;
  const leader = wrapper ?? item.pid;
  if (!leader) {
    return { cpuUsec: null, ioBytes: null };
  }

  const listed = await processes();
  const roots = [leader.pid, item.pid?.agentPid].filter(pid =>
    Number.isInteger(pid)
  );
  // Without a control group, what the agent moved out of its tree counts too.
  const apart = await carrying(listed, grouped(launcher) ? {} : item);
  const tree = processTree(listed, [
    .../** @type {number[]} */ (roots),
    ...apart.map(stat => stat.pid),
  ]);
  const below = tree.filter(stat => stat.pid !== leader.pid);
  const moved = await Promise.all(below.map(stat => ioBytes(stat.pid)));
  const readable = moved.filter(bytes => bytes !== null);
  const io = readable.length
    ? readable.reduce((sum, bytes) => sum + bytes, 0)
    : null;
  if (grouped(launcher)) {
    const group = await cgroupUsage(leader.pid);
    if (group) {
      return { cpuUsec: group.cpuUsec, ioBytes: io };
    }
  }
  if (!tree.length) {
    return { cpuUsec: null, ioBytes: io };
  }

  const { clockTicks } = await systemConstants();
  const ticks = tree.reduce(
    (sum, stat) => sum + stat.utime + stat.stime + (stat.waitedTime ?? 0),
    0
  );

  return { cpuUsec: (ticks / clockTicks) * 1e6, ioBytes: io };
};
