import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * The unified (cgroup v2) path of a process, e.g.
 * `/user.slice/user-1000.slice/user@1000.service/app.slice/x.service`.
 *
 * @param {number} pid - The process
 * @returns {Promise<string | null>} The path, or null without cgroup v2 or the
 * process
 */
export const readCgroupPath = async pid => {
  try {
    const text = await readFile(`/proc/${pid}/cgroup`, 'utf8');
    const line = text.split('\n').find(entry => entry.startsWith('0::'));

    return line?.slice(3).trim() || null;
  } catch {
    return null;
  }
};

/**
 * CPU time and memory of a cgroup v2 directory.
 *
 * @param {string} cgroupPath - The cgroup, as `readCgroupPath` gives it
 * @param {string} [root] - Where the cgroup v2 hierarchy is mounted
 * @returns {Promise<{ cpuUsec: number, memoryBytes: number, tasks:number|null, tasksMax:number|null, memoryMax:number|null } | null>} CPU µs
 * and bytes, or null when unreadable
 */
export const readCgroupStats = async (cgroupPath, root = '/sys/fs/cgroup') => {
  try {
    const dir = join(root, cgroupPath);
    const cpu = await readFile(join(dir, 'cpu.stat'), 'utf8');
    const memory = await readFile(join(dir, 'memory.current'), 'utf8');
    /**
     * A missing controller or an unlimited resource reads as null.
     *
     * @param {string} file - A cgroup counter or ceiling
     * @returns {Promise<number|null>} The finite value, if present
     */
    const counter = async file => {
      const value = await readFile(join(dir, file), 'utf8').catch(() => 'max');
      return Number.isFinite(Number(value)) ? Number(value) : null;
    };
    const tasks = await counter('pids.current');
    const tasksMax = await counter('pids.max');
    const memoryMax = await counter('memory.max');
    const usage = /^usage_usec\s+(\d+)/m.exec(cpu);

    return {
      cpuUsec: Number(usage?.[1] ?? 0),
      memoryBytes: Number(memory.trim()),
      tasks,
      tasksMax,
      memoryMax,
    };
  } catch {
    return null;
  }
};

/**
 * CPU and memory of a job's cgroup, which also counts daemons an agent forked
 * into a new session.
 *
 * @param {number} pid - A process of the job
 * @returns {ReturnType<typeof readCgroupStats>} The
 * cgroup's figures, or null when it has none
 */
export const cgroupUsage = async pid => {
  const cgroup = await readCgroupPath(pid);
  if (cgroup === null) {
    return null;
  }

  return readCgroupStats(cgroup);
};
