import { GPU_LABEL } from '#config/constants.mjs';
import { pathExists } from '#core/fs.mjs';
import { minimalEnv, runCommand } from '#core/process.mjs';

import {
  DOCKER_GPU_ARGS,
  GPU_DEVICES,
  GPU_PROBE_COMMAND,
  GPU_PROBE_IMAGE,
  GPU_PROBE_OUTPUT_MAX,
  GPU_PROBE_TIMEOUT_MS,
} from './constants.mjs';

/** @import { LeasedJob } from '#services/types.d.ts' */
/** @import { GpuProbe, GpuVendor } from './types.d.ts' */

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
 * The `docker run` flags that give a container a vendor's GPUs.
 *
 * @param {GpuVendor} vendor - The vendor
 * @returns {string[]} The flags
 */
export const dockerGpuArgs = vendor => [...DOCKER_GPU_ARGS[vendor]];

/**
 * What a GPU job learns about the GPU through its environment:
 * `VESPIARY_GPU` (the vendor, or `none`) and `VESPIARY_DOCKER_GPU_ARGS` (the
 * flags to add to `docker run`).
 *
 * @param {GpuVendor | null | undefined} vendor - The vendor found here, or
 * undefined for a job that asked for no GPU
 * @returns {Record<string, string>} The variables, none for such a job
 */
export const gpuEnv = vendor => {
  if (vendor === undefined) {
    return {};
  }

  return {
    VESPIARY_GPU: vendor ?? 'none',
    VESPIARY_DOCKER_GPU_ARGS: vendor ? dockerGpuArgs(vendor).join(' ') : '',
  };
};

/**
 * Runs a throwaway container with the GPU as the current user, through the
 * Docker its environment points at, the way a job would.
 *
 * @param {NodeJS.ProcessEnv} env - The environment, for PATH and DOCKER_HOST
 * @param {{ exists?: (path: string) => Promise<boolean> }} [options] - A
 * path check, for tests
 * @returns {Promise<GpuProbe>} The vendor and how the container exited
 */
export const probeGpu = async (env, options = {}) => {
  const vendor = await gpuVendor(options.exists);
  if (!vendor) {
    return { vendor, code: null, errorCode: null, output: '' };
  }

  const result = await runCommand(
    'docker',
    [
      'run',
      '--rm',
      ...dockerGpuArgs(vendor),
      GPU_PROBE_IMAGE,
      ...GPU_PROBE_COMMAND[vendor],
    ],
    { env: minimalEnv(env), timeoutMs: GPU_PROBE_TIMEOUT_MS }
  );
  const said = result.code === 0 ? result.stdout : result.stderr;

  return {
    vendor,
    code: result.code,
    errorCode: result.errorCode ?? null,
    output: (result.error ?? said).trim().slice(0, GPU_PROBE_OUTPUT_MAX),
  };
};
