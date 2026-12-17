import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { GPU_LABEL } from '#config/constants.mjs';
import { pathExists } from '#core/fs.mjs';
import { minimalEnv, runCommand } from '#core/process.mjs';

import {
  AMD_FALLBACK_GROUP,
  DOCKER_GPU_ARGS,
  DRI_DIR,
  GPU_DEVICES,
  GPU_PROBE_COMMAND,
  GPU_PROBE_IMAGE,
  GPU_PROBE_OUTPUT_MAX,
  GPU_PROBE_TIMEOUT_MS,
} from './constants.mjs';

/** @import { LeasedJob } from '#services/types.d.ts' */
/** @import { GpuGrant, GpuProbe, GpuVendor } from './types.d.ts' */

/**
 * The GPU vendor whose driver is loaded here, by its device nodes. Cheap
 * enough to call for every GPU job, and it sees what a container could get.
 *
 * @param {(path: string) => Promise<boolean>} [exists] - Checks a path, for
 * tests
 * @returns {Promise<GpuVendor | null>} The vendor, or null without one
 */
export const gpuVendor = async (exists = pathExists) => {
  for (const [vendor, device] of GPU_DEVICES) {
    const found = await exists(device);
    if (found) {
      return vendor;
    }
  }

  return null;
};

/**
 * Whether a job asked for the GPU.
 *
 * @param {Pick<LeasedJob, 'labels'>} job - The job
 * @returns {boolean} True when it carries the GPU label
 */
export const wantsGpu = job => job.labels.includes(GPU_LABEL);

/**
 * @typedef {object} DeviceDeps
 * @property {(path: string) => Promise<number | null>} [gidOf] - The gid
 * that owns a path, null when it is missing, for tests
 * @property {(dir: string) => Promise<string[]>} [list] - A directory's
 * entries, for tests
 */

/**
 * The gid that owns a path, or null when it is missing.
 *
 * @param {string} path - The path
 * @returns {Promise<number | null>} The gid
 */
const gidOrNull = async path => {
  try {
    const info = await stat(path);

    return info.gid;
  } catch {
    return null;
  }
};

/**
 * A directory's entries, none when it can't be read.
 *
 * @param {string} dir - The directory
 * @returns {Promise<string[]>} The entry names
 */
const entriesOrNone = async dir => {
  try {
    const names = await readdir(dir);

    return names;
  } catch {
    return [];
  }
};

/**
 * The gids that own /dev/kfd and the render nodes, which a non-root process
 * in a container needs to open them. Current distributions give the render
 * nodes to `render`, older ones to `video`.
 *
 * @param {DeviceDeps} [deps] - Fakes, for tests
 * @returns {Promise<number[]>} The gids, root's left out
 */
export const amdDeviceGids = async (deps = {}) => {
  const gidOf = deps.gidOf ?? gidOrNull;
  const names = await (deps.list ?? entriesOrNone)(DRI_DIR);
  const paths = [
    '/dev/kfd',
    ...names
      .filter(name => name.startsWith('renderD'))
      .map(name => join(DRI_DIR, name)),
  ];
  const gids = new Set();
  for (const path of paths) {
    const gid = await gidOf(path);
    if (gid !== null && gid !== 0) {
      gids.add(gid);
    }
  }

  return [...gids].toSorted((a, b) => a - b);
};

/**
 * The `docker run` flags that give a container a vendor's GPUs. AMD's add
 * the groups that own the devices by gid, or `video` when none were found.
 *
 * @param {GpuVendor} vendor - The vendor
 * @param {number[]} [gids] - The device groups, for AMD
 * @returns {string[]} The flags
 */
export const dockerGpuArgs = (vendor, gids = []) => {
  if (vendor === 'nvidia') {
    return [...DOCKER_GPU_ARGS.nvidia];
  }

  const groups = gids.length > 0 ? gids.map(String) : [AMD_FALLBACK_GROUP];

  return [
    ...DOCKER_GPU_ARGS.amd,
    ...groups.flatMap(group => ['--group-add', group]),
  ];
};

/**
 * The GPU found here and the `docker run` flags that give it to a
 * container, or null without one.
 *
 * @param {{ exists?: (path: string) => Promise<boolean> } & DeviceDeps}
 * [deps] - Fakes, for tests
 * @returns {Promise<GpuGrant | null>} The grant
 */
export const gpuGrant = async (deps = {}) => {
  const vendor = await gpuVendor(deps.exists);
  if (!vendor) {
    return null;
  }

  let gids = /** @type {number[]} */ ([]);
  if (vendor === 'amd') {
    gids = await amdDeviceGids(deps);
  }

  return { vendor, dockerArgs: dockerGpuArgs(vendor, gids) };
};

/**
 * What a GPU job learns about the GPU through its environment:
 * `VESPIARY_GPU` (the vendor, or `none`) and `VESPIARY_DOCKER_GPU_ARGS` (the
 * flags to add to `docker run`).
 *
 * @param {GpuGrant | null | undefined} grant - The GPU found here, or
 * undefined for a job that asked for no GPU
 * @returns {Record<string, string>} The variables, none for such a job
 */
export const gpuEnv = grant => {
  if (grant === undefined) {
    return {};
  }

  return {
    VESPIARY_GPU: grant?.vendor ?? 'none',
    VESPIARY_DOCKER_GPU_ARGS: grant ? grant.dockerArgs.join(' ') : '',
  };
};

/**
 * Runs a throwaway container with the GPU as the current user, through the
 * Docker its environment points at, the way a job would.
 *
 * @param {NodeJS.ProcessEnv} env - The environment, for PATH and DOCKER_HOST
 * @param {{ exists?: (path: string) => Promise<boolean> } & DeviceDeps}
 * [options] - Fakes, for tests
 * @returns {Promise<GpuProbe>} The vendor and how the container exited
 */
export const probeGpu = async (env, options = {}) => {
  const grant = await gpuGrant(options);
  if (!grant) {
    return { vendor: null, code: null, errorCode: null, output: '' };
  }

  const result = await runCommand(
    'docker',
    [
      'run',
      '--rm',
      ...grant.dockerArgs,
      GPU_PROBE_IMAGE,
      ...GPU_PROBE_COMMAND[grant.vendor],
    ],
    { env: minimalEnv(env), timeoutMs: GPU_PROBE_TIMEOUT_MS }
  );
  const said = result.code === 0 ? result.stdout : result.stderr;

  return {
    vendor: grant.vendor,
    code: result.code,
    errorCode: result.errorCode ?? null,
    output: (result.error ?? said).trim().slice(0, GPU_PROBE_OUTPUT_MAX),
  };
};
