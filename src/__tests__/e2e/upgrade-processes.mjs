import childProcess from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { readdir, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';

import { readTextFile } from '#core/fs.mjs';
import { createPaths } from '#core/paths.mjs';
import { STOP_FILE } from '#executor/constants.mjs';
import {
  listProcesses,
  parseProcStat,
  processTree,
  signalGroup,
} from '#executor/proc.mjs';
import { waitUntil } from '#test/wait.mjs';

/** @import { ChildProcess, SpawnOptions } from 'node:child_process' */
/** @import { TestContext } from 'node:test' */
/** @import { ProcStat } from '#executor/types.d.ts' */

const launchHook = new URL('./upgrade-wrapper-launch.mjs', import.meta.url)
  .href;
const launchFile = 'upgrade-child-identities';

/**
 * Reads proc data that may disappear when a child exits.
 * @param {string} path - File in the mounted proc filesystem
 */
function readProc(path) {
  try {
    return readFileSync(`/proc/${path}`, 'utf8');
  } catch {
    return '';
  }
}

/**
 * Reads namespace IDs in order from the proc mount's namespace inward.
 * @param {string} status - A proc status file
 * @param {'NSpid' | 'NSpgid'} field - The ID to read
 */
function namespaceIds(status, field) {
  const values = status.match(new RegExp(`^${field}:[ \t]+([\\d \t]+)$`, 'm'));
  return values?.[1]?.trim().split(/\s+/).map(Number) ?? [];
}

/**
 * Tracks descendants of recorded launches, keeping their identities after
 * reparenting. A previous group number alone proves nothing about ownership.
 * @param {ProcStat[]} processes - Snapshot in the proc mount's namespace
 * @param {Map<number, number>} identities - Observed PID and start tick pairs
 */
export function ownedProcesses(processes, identities) {
  const roots = processes
    .filter(p => identities.get(p.pid) === p.startTime)
    .map(p => p.pid);
  const owned = processTree(processes, roots);
  for (const p of owned) {
    identities.set(p.pid, p.startTime);
  }
  return owned.filter(p => p.state !== 'Z' && p.state !== 'X');
}

/**
 * Kills groups that still have a verified member visible in the runner's
 * namespace, even if the group leader has exited.
 * @param {ProcStat[]} owned - Live members of recorded test process trees
 * @param {number} level - Runner's namespace index in proc status
 * @param {typeof readProc} [read] - Proc reader
 * @param {typeof signalGroup} [signal] - Group signaling function
 */
export function killOwnedGroups(
  owned,
  level,
  read = readProc,
  signal = signalGroup
) {
  const signaled = new Set();
  for (const p of owned) {
    if (signaled.has(p.pgrp)) {
      continue;
    }
    const ids = namespaceIds(read(`${p.pid}/status`), 'NSpgid');
    const group = ids[level];
    if (ids[0] !== p.pgrp || group === undefined || group <= 1) {
      continue;
    }
    const current = parseProcStat(read(`${p.pid}/stat`));
    if (
      current?.startTime === p.startTime &&
      current.pgrp === p.pgrp &&
      current.state !== 'Z' &&
      current.state !== 'X' &&
      signal(group, 'SIGKILL')
    ) {
      signaled.add(p.pgrp);
    }
  }
}

/**
 * Resolves a newly spawned child in the proc mount's namespace.
 * @param {number} pid - Child PID in the runner's namespace
 * @param {number[]} self - Runner's PIDs in proc
 */
function launchedChild(pid, self) {
  const [runner] = self;
  if (runner === undefined) {
    return null;
  }
  // The kernel reports this thread's children in proc's namespace.
  const candidates =
    self.length === 1
      ? [String(pid)]
      : readProc(`${runner}/task/${runner}/children`).trim().split(/\s+/);
  for (const candidate of candidates.filter(Boolean)) {
    const stat = parseProcStat(readProc(`${candidate}/stat`));
    const ids = namespaceIds(readProc(`${candidate}/status`), 'NSpid');
    if (stat?.ppid === runner && ids[self.length - 1] === pid) {
      return stat;
    }
  }
  return null;
}

/**
 * Runs in each fixture wrapper before its entry point. Record detached agent
 * groups at spawn, while the parent link and PID namespace can be verified.
 * @param {string} home - The private test home from the wrapper command
 */
export function recordChildLaunches(home) {
  const self = namespaceIds(readProc('self/status'), 'NSpid');
  const file = join(home, launchFile);
  childProcess.spawn = new Proxy(childProcess.spawn, {
    apply(spawn, receiver, args) {
      const child = /** @type {ChildProcess} */ (
        Reflect.apply(spawn, receiver, args)
      );
      const options = Array.isArray(args[1]) ? args[2] : args[1];
      if (options?.detached && child.pid) {
        const stat = launchedChild(child.pid, self);
        if (stat) {
          appendFileSync(file, `${stat.pid} ${stat.startTime}\n`);
        }
      }

      return child;
    },
  });
  syncBuiltinESMExports();
}

/**
 * Tracks wrappers launched by either daemon and records their detached
 * children before the wrappers can exit or lose their parent links.
 * @param {TestContext} t - The upgrade case launching both daemons
 * @param {string} home - The private test home
 */
export function trackJobProcesses(t, home) {
  const paths = createPaths(home);
  const self = namespaceIds(readProc('self/status'), 'NSpid');
  const level = self.length - 1;
  const spawn = childProcess.spawn;
  /** @type {Set<ChildProcess>} */
  const wrappers = new Set();
  /** @type {Map<number, number>} */
  const identities = new Map();

  const hook = t.mock.method(
    childProcess,
    'spawn',
    (
      /** @type {string} */ command,
      /** @type {string[]} */ args,
      /** @type {SpawnOptions} */ options
    ) => {
      if (
        command === process.execPath &&
        options?.detached &&
        args?.length === 6 &&
        args[1] === 'exec-wrapper' &&
        args[2] === '--job' &&
        args[4] === '--home' &&
        args[5] === home
      ) {
        const child = spawn(
          command,
          ['--import', launchHook, ...args],
          options
        );
        if (child.pid) {
          wrappers.add(child);
          child.once('exit', () => wrappers.delete(child));
          const stat = launchedChild(child.pid, self);
          if (stat) {
            identities.set(stat.pid, stat.startTime);
          }
        }

        return child;
      }
      return spawn(command, args, options);
    }
  );
  syncBuiltinESMExports();
  t.after(() => {
    hook.mock.restore();
    syncBuiltinESMExports();
  });

  /** Loads recorded launches and follows any remaining parent links. */
  const remember = async () => {
    if (level < 0) {
      return [];
    }
    const processes = await listProcesses();
    const recorded = await readTextFile(join(home, launchFile));
    const launches = new Set(recorded?.split('\n'));
    for (const p of processes) {
      if (launches.has(`${p.pid} ${p.startTime}`)) {
        identities.set(p.pid, p.startTime);
      }
    }
    return ownedProcesses(processes, identities);
  };

  return {
    remember,

    /** Requests graceful shutdown first and waits through forced cleanup. */
    async stop() {
      const live = await remember();
      if (live.length === 0 && wrappers.size === 0) {
        return;
      }

      const jobs = await readdir(paths.jobsDir, { withFileTypes: true });
      for (const dir of jobs.filter(entry => entry.isDirectory())) {
        await writeFile(
          join(paths.jobsDir, dir.name, STOP_FILE),
          'upgrade test cleanup\n'
        );
      }

      const forceAfter = Date.now() + 5000;
      await waitUntil(
        async () => {
          const owned = await remember();
          if (Date.now() >= forceAfter) {
            killOwnedGroups(owned, level);
          }
          return owned.length === 0 && wrappers.size === 0;
        },
        { what: 'the upgrade test job processes to exit', intervalMs: 100 }
      );
    },
  };
}
