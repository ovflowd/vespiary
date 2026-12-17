import { GPU_LABEL } from '#config/constants.mjs';
import { GPU_PROBE_TIMEOUT_MS } from '#executor/constants.mjs';
import { gpuVendor, probeGpu } from '#executor/gpu.mjs';
import { requestAgent } from '#executor/isolation.mjs';

/** @import { BootstrapConfig } from '#config/types.d.ts' */
/** @import { GpuProbe } from '#executor/types.d.ts' */
/** @import { Check } from '../types.d.ts' */

/** Time for the launcher to answer once the container has run. */
const REPLY_SLACK_MS = 15_000;

/**
 * @typedef {object} GpuCheckOptions
 * @property {BootstrapConfig | null} config - The bootstrap config, if it
 * loaded
 * @property {NodeJS.ProcessEnv} env - The environment docker runs in, when it
 * runs here
 * @property {NodeJS.Platform} [platform] - The platform, for tests
 * @property {(env: NodeJS.ProcessEnv) => Promise<GpuProbe>} [probe] - Runs
 * the probe here, for tests
 * @property {(path: string) => Promise<boolean>} [exists] - Checks a device
 * node, for tests
 */

/**
 * Runs a GPU container as the user jobs run as: through the agent launcher
 * when there is an agent user, since its Docker is what jobs reach.
 *
 * @param {BootstrapConfig | null} config - The bootstrap config
 * @param {GpuCheckOptions} options - The environment and probe for a local
 * run
 * @returns {Promise<{ who: string, probe: GpuProbe | null, problem: string |
 * null }>} Who it ran as, how it went, or why it could not run
 */
const runProbe = async (config, options) => {
  const agentUser = config?.executor.agentUser;
  if (!agentUser) {
    const probe = await (options.probe ?? probeGpu)(options.env);

    return { who: 'this user', probe, problem: null };
  }

  const who = `the agent user (${agentUser})`;
  try {
    const reply = await requestAgent(
      config.executor.agentSocket,
      { op: 'gpu' },
      { timeoutMs: GPU_PROBE_TIMEOUT_MS + REPLY_SLACK_MS }
    );

    return {
      who,
      probe: reply.gpu ?? null,
      problem: reply.gpu
        ? null
        : 'the agent launcher did not run the probe (an older vespiary?)',
    };
  } catch (error) {
    return { who, probe: null, problem: /** @type {Error} */ (error).message };
  }
};

/**
 * The check of a node without the GPU label: no container runs, since
 * pulling an image on every doctor run is only worth it where GPU jobs land.
 *
 * @param {{ id: string, label: string }} check - The check's id and label
 * @param {GpuCheckOptions} options - The device node check, for tests
 * @returns {Promise<Check>} The check
 */
const unlabelledCheck = async (check, options) => {
  const vendor = await gpuVendor(options.exists);

  return {
    ...check,
    status: 'skip',
    detail: vendor
      ? `a ${vendor} GPU driver is loaded; for GPU jobs, run vespiary install gpu and add the ${GPU_LABEL} label`
      : 'no GPU driver loaded',
  };
};

/**
 * Checks that a container started with the GPU sees it, as the user jobs run
 * as: `docker run --gpus all` for NVIDIA, the ROCm devices for AMD. Only on
 * a node labelled gpu, which GPU jobs land on.
 *
 * @param {GpuCheckOptions} options - The config, the environment and fakes
 * @returns {Promise<Check>} The check
 */
export const gpuCheck = async options => {
  const { config, platform = process.platform } = options;
  const check = { id: 'gpu', label: 'GPU containers' };
  if (platform === 'darwin') {
    return {
      ...check,
      status: 'skip',
      detail:
        'Docker on macOS gives containers no GPU; Apple GPUs run work natively',
    };
  }

  if (platform !== 'linux') {
    return { ...check, status: 'skip', detail: 'checked on Linux only' };
  }

  if (!config?.cluster.labels.includes(GPU_LABEL)) {
    return unlabelledCheck(check, options);
  }

  const { who, probe, problem } = await runProbe(config, options);
  if (!probe) {
    return {
      ...check,
      status: 'fail',
      detail: `could not run a GPU container as ${who}: ${problem}`,
    };
  }

  if (!probe.vendor) {
    return {
      ...check,
      status: 'fail',
      detail: `this node has the ${GPU_LABEL} label, but no NVIDIA or AMD driver is loaded`,
    };
  }

  return probeCheck(check, { probe, who });
};

/**
 * The check for a probe that ran.
 *
 * @param {{ id: string, label: string }} check - The check's id and label
 * @param {{ probe: GpuProbe, who: string }} outcome - How the probe went,
 * and as whom
 * @returns {Check} The check
 */
const probeCheck = (check, { probe, who }) => {
  const flags = probe.vendor === 'nvidia' ? '--gpus all' : 'the ROCm devices';
  if (probe.code === 0) {
    const seen = probe.output.split('\n')[0];

    return {
      ...check,
      status: 'ok',
      detail: `docker run with ${flags} works as ${who}: ${seen}`,
    };
  }

  const said =
    probe.errorCode === 'ENOENT'
      ? 'docker not found'
      : probe.output.split('\n')[0] || `exit code ${probe.code}`;

  return {
    ...check,
    status: 'fail',
    detail: `docker run with ${flags} fails as ${who}: ${said}; see vespiary install gpu`,
    data: { ...probe },
  };
};
