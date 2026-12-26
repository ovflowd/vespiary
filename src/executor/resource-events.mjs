import { watch } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { runCommand } from '#core/process.mjs';
import { parseJsonOrNull } from '#core/text.mjs';

import { COMMAND_PROBE_TIMEOUT_MS } from './constants.mjs';
import { unitName } from './launcher.mjs';
import { jobGroup, memoryCounter } from './pool/cgroup.mjs';

/** @import {TrackedJob} from './types.d.ts' */

/**
 * The kernel counts refused forks separately from OOM kills. Merely
 * reclaiming memory at the ceiling does not mean a process died.
 *
 * @param {string} dir - Unit cgroup
 * @returns {Promise<string|null>} A diagnosis with the effective unit limit
 */
export const resourceFailure = async dir => {
  const observations = [];
  for (const [controller, event] of [
    ['memory', 'oom_kill'],
    ['pids', 'max'],
  ]) {
    const events = await readFile(
      join(dir, `${controller}.events`),
      'utf8'
    ).catch(() => '');
    if (!new RegExp(`^${event} [1-9]`, 'm').test(events)) {
      continue;
    }
    const max = await readFile(join(dir, `${controller}.max`), 'utf8').catch(
      () => 'max'
    );
    const limit = Number(max);
    if (controller === 'pids') {
      observations.push(
        Number.isFinite(limit)
          ? `ran out of tasks (limit ${limit})`
          : 'ran out of tasks'
      );
      continue;
    }
    if (!Number.isFinite(limit)) {
      observations.push('ran out of memory');
      continue;
    }
    const size =
      limit % 2 ** 30 === 0
        ? `${limit / 2 ** 30} GiB`
        : `${limit / 2 ** 20} MiB`;
    observations.push(`ran out of memory (limit ${size})`);
  }
  return observations.join(', ') || null;
};

/**
 * A nested launcher can inherit a Vespiary unit. Its counters include every
 * earlier attempt and other processes still in the unit. Only attribute
 * them to a wrapper in a separate group.
 * @param {number} pid - Wrapper
 * @param {number} launcher - Process outside the attempt
 * @param {typeof jobGroup} [lookup] - Kernel membership lookup
 * @returns {Promise<string|null>} Dedicated job unit, if identified
 */
export async function attemptGroup(pid, launcher, lookup = jobGroup) {
  const group = await lookup(pid);
  if (!group) {
    return null;
  }
  const inherited = await lookup(launcher);
  return group === inherited ? null : group;
}

/**
 * Capture events before systemd removes the cgroup, even when the kernel
 * kills the wrapper itself and it cannot leave a status.
 *
 * @param {TrackedJob} item - A launched or reattached attempt
 */
export const watchResources = async item => {
  if (!item.pid || item.state.launcher === 'detached') {
    return;
  }
  const dir = await attemptGroup(item.pid.pid, process.pid);
  if (!dir || item.finishing) {
    return;
  }
  const controller = new AbortController();
  item.resourceWatch = controller;
  item.oomGroup = dir.slice('/sys/fs/cgroup'.length);
  let reading = false;
  let changed = false;
  /** Coalesce bursts of reclaim notifications without losing a final kill. */
  const update = async () => {
    if (reading) {
      changed = true;
      return;
    }
    reading = true;
    do {
      changed = false;
      const [failure, peak] = await Promise.all([
        resourceFailure(dir),
        memoryCounter(dir, 'memory.peak'),
      ]);
      item.memoryPeak = Math.max(item.memoryPeak ?? 0, peak ?? 0);
      if (failure) {
        item.resourceError = failure;
      }
    } while (changed && !controller.signal.aborted);
    reading = false;
  };
  for (const name of ['memory.events', 'pids.events']) {
    try {
      const watcher = watch(
        join(dir, name),
        { persistent: false, signal: controller.signal },
        () => void update()
      );
      watcher.on('error', () => watcher.close());
    } catch {
      // The unit may have exited already or lack this controller.
    }
  }
  await update();
};

/**
 * Preserve an immediate failure even if monitoring has not started yet.
 *
 * @param {{jobId:string,shared:boolean,attempt:string}} spec - This attempt's launch
 * @returns {Promise<{resourceError?:string,memoryPeak?:number}>} Final counters
 */
export const wrapperFailure = async ({ jobId, shared, attempt }) => {
  const dir = await attemptGroup(process.pid, process.ppid);
  if (
    !dir ||
    (!shared && basename(dir) !== `${unitName(`${jobId}-${attempt}`)}.service`)
  ) {
    return {};
  }
  const [resourceError, memoryPeak] = await Promise.all([
    resourceFailure(dir),
    memoryCounter(dir, 'memory.peak'),
  ]);
  return {
    resourceError: resourceError ?? undefined,
    memoryPeak: memoryPeak ?? undefined,
  };
};

/**
 * A unit-wide counter is evidence of pressure, not of which child died.
 * @param {string|undefined} event - Observed unit event
 * @param {{signal:string|null,error:string|null,exitCode:number|null}|null} status - Agent exit
 * @param {string} tail - Agent stderr
 * @param {boolean} [wrapperKilled] - Kernel identified the wrapper as the OOM victim
 * @returns {boolean}
 * True only when the exit is consistent with the recorded resource event.
 */
export const causedExit = (event, status, tail, wrapperKilled = false) => {
  if (!status) {
    return wrapperKilled && !!event?.startsWith('ran out of memory');
  }
  if (!event) {
    return false;
  }
  if (event.startsWith('ran out of memory')) {
    return status.signal === 'SIGKILL';
  }
  if (!event.startsWith('ran out of tasks')) {
    return false;
  }
  const last = tail.trimEnd().split('\n').at(-1) ?? '';
  return (
    status.exitCode !== 0 &&
    /(?:fork|spawn|pthread_create).*(?:EAGAIN|Resource temporarily unavailable)/i.test(
      status.error || last
    )
  );
};

/**
 * A unit counter alone cannot identify the victim. Check the kernel's
 * victim record for this attempt only if the wrapper left no status.
 * @param {TrackedJob} item - Failed attempt
 * @returns {Promise<boolean>}
 * False when the kernel log does not name this attempt as the victim.
 */
export const wrapperOom = async item => {
  if (!item.oomGroup || !item.pid || item.state.launchedAt === null) {
    return false;
  }
  const { code, stdout } = await runCommand(
    'journalctl',
    [
      '--kernel',
      '--quiet',
      '--output=json',
      '--output-fields=MESSAGE',
      `--since=@${Math.floor(item.state.launchedAt / 1000)}`,
      `--grep=^oom-kill:.*pid=${item.pid.pid},`,
    ],
    { timeoutMs: COMMAND_PROBE_TIMEOUT_MS }
  );
  return code === 0 && namesVictim(stdout, item.oomGroup, item.pid.pid);
};

/**
 * @param {string} records - Newline-delimited journal JSON
 * @param {string} group - Watched cgroup
 * @param {number} pid - Wrapper pid
 * @returns {boolean}
 * True when a complete record identifies the expected cgroup and PID.
 */
export const namesVictim = (records, group, pid) =>
  records.split('\n').some(line => {
    // A task name can contain a newline. Keep journal record boundaries
    // intact and trust only the suffix appended by the kernel.
    const message = parseJsonOrNull(line)?.MESSAGE;
    if (typeof message !== 'string') {
      return false;
    }
    const victim =
      /^oom-kill:.*?,task_memcg=([^,]+),task=.*,pid=(\d+),uid=\d+$/s.exec(
        message
      );
    return victim?.[1] === group && victim[2] === String(pid);
  });
