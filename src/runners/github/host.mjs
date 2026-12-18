import { readFile, statfs } from 'node:fs/promises';
import { join } from 'node:path';

import { RUNNERS_SLICE } from '../constants.mjs';
import { ciUnit } from '../manifest.mjs';
import { ensureRunner, installRunner } from './release.mjs';

/** @import { FetchFn, GithubHostDeps, RunnerDownload } from './types.d.ts' */

/**
 * The cgroup path of a slice. systemd reads each dash in a slice's name as
 * a level: `a-b.slice` lives at `a.slice/a-b.slice`.
 *
 * @param {string} slice - The slice, such as `vespiary-runners.slice`
 * @returns {string} Its path below the cgroup root
 */
export const sliceCgroupPath = slice => {
  const parts = slice.replace(/\.slice$/, '').split('-');

  return parts
    .map((_, index) => `${parts.slice(0, index + 1).join('-')}.slice`)
    .join('/');
};

/** Where systemd keeps the cgroups of the runner slots. */
export const RUNNERS_CGROUP = join(
  '/sys/fs/cgroup',
  sliceCgroupPath(RUNNERS_SLICE)
);

/**
 * Reads a small file, or null.
 *
 * @param {string} path - The file
 * @returns {Promise<string | null>} Its text
 */
const readSmall = async path => {
  try {
    const text = await readFile(path, 'utf8');

    return text;
  } catch {
    return null;
  }
};

/**
 * What the GitHub reconciler reads from this host: free disk, the slot
 * units' cgroups (a `Runner.Worker` process means a job, whatever GitHub or
 * the job's hooks say) and the verified runner cache.
 *
 * @param {{ fetch?: FetchFn, cgroupRoot?: string,
 * downloadHosts?: readonly string[] }} [options] - fetch, the cgroup root
 * and download hosts, for tests
 * @returns {GithubHostDeps} The host
 */
export const createGithubHost = (options = {}) => {
  const root = options.cgroupRoot ?? RUNNERS_CGROUP;

  return {
    /**
     * Free bytes for unprivileged users on a path's filesystem.
     *
     * @param {string} path - The path
     * @returns {Promise<number | null>} The bytes, or null when unknown
     */
    async diskFree(path) {
      try {
        const info = await statfs(path);

        return info.bavail * info.bsize;
      } catch {
        return null;
      }
    },
    /**
     * Whether a slot's unit runs `Runner.Worker`, the process of a job.
     *
     * @param {number} slot - The slot
     * @returns {Promise<boolean>} True when it does
     */
    async workerAlive(slot) {
      const procs = await readSmall(join(root, ciUnit(slot), 'cgroup.procs'));

      for (const pid of (procs ?? '').split('\n').filter(Boolean)) {
        const comm = await readSmall(join('/proc', pid, 'comm'));

        if (comm?.trim().startsWith('Runner.Worker')) {
          return true;
        }
      }

      return false;
    },
    /**
     * The memory a slot's unit uses.
     *
     * @param {number} slot - The slot
     * @returns {Promise<number | null>} The bytes, or null when unknown
     */
    async memoryOf(slot) {
      const text = await readSmall(join(root, ciUnit(slot), 'memory.current'));
      const value = Number(text?.trim());

      return text && Number.isFinite(value) ? value : null;
    },
    /**
     * Makes sure the newest verified runner is cached.
     *
     * @param {Parameters<GithubHostDeps['ensureRunner']>[0]} input - The
     * install root, client, scope and architecture
     * @returns {Promise<string>} The version
     */
    ensureRunner: input =>
      ensureRunner(input, {
        fetch: options.fetch ?? globalThis.fetch,
        downloadHosts: options.downloadHosts,
      }),
    /**
     * Puts an archive its primary listed into the cache.
     *
     * @param {string} cacheRoot - The install root
     * @param {RunnerDownload} download - The archive and its checksum
     * @returns {Promise<string>} The version
     */
    installRunner: (cacheRoot, download) =>
      installRunner(cacheRoot, download, {
        fetch: options.fetch ?? globalThis.fetch,
        downloadHosts: options.downloadHosts,
      }),
  };
};
