import { GPU_LABEL } from '#config/constants.mjs';

import {
  DOCKER_INSTALL_DOCS,
  NVIDIA_TOOLKIT,
  ROCM_DOCS,
} from '../constants.mjs';

/**
 * @import {
 *   DistroFamily,
 *   GpuHost,
 *   GpuPlan,
 *   GpuStep,
 * } from '../types.d.ts'
 */

/**
 * @typedef {object} GpuTarget
 * @property {string} user - Whose Docker gets the GPU
 * @property {string} home - That user's home, for rootless Docker's config
 * @property {boolean} self - Whether that user is the one running this
 * @property {boolean} rootless - Whether that Docker is rootless
 * @property {boolean} runtimeConfigured - Whether that Docker's daemon.json
 * already registers NVIDIA's runtime
 * @property {string[]} userGroups - The groups that user is in
 * @property {string[]} labels - This node's labels
 * @property {boolean} [agentUser] - Whether that user is
 * `executor.agentUser`, whose jobs reach only its own rootless Docker
 */

/**
 * How to install the NVIDIA driver on each distro family. Only Ubuntu's
 * picks the right driver by itself, so only it runs; the rest are printed.
 *
 * @type {Record<DistroFamily, string>}
 */
const DRIVER_HINTS = {
  debian:
    'Debian: enable the non-free components, then apt-get install nvidia-driver firmware-misc-nonfree',
  rhel: 'Fedora/RHEL: enable RPM Fusion (Fedora) or the CUDA repository (RHEL), then dnf install akmod-nvidia',
  suse: 'openSUSE: zypper install-new-recommends --repo NVIDIA (after adding the NVIDIA repository)',
  arch: 'Arch: pacman -S nvidia-open (or nvidia for GPUs older than Turing)',
};

/**
 * The step that installs the NVIDIA driver, run on Ubuntu, printed elsewhere.
 *
 * @param {GpuHost} host - What was found
 * @returns {GpuStep} The step
 */
const driverStep = host => {
  const why = 'install the NVIDIA driver, then reboot';
  if (host.distro.id === 'ubuntu') {
    return {
      id: 'nvidia-driver',
      why,
      as: 'root',
      argv: ['ubuntu-drivers', 'install'],
    };
  }

  const hint = host.distro.family ? DRIVER_HINTS[host.distro.family] : null;

  return {
    id: 'nvidia-driver',
    why,
    as: 'manual',
    text: hint ?? `see your distribution's NVIDIA driver instructions`,
  };
};

/**
 * A root step that downloads a file over HTTPS.
 *
 * @param {string} id - The step id
 * @param {string} why - What it is for
 * @param {{ url: string, to: string }} file - Where from and where to
 * @returns {GpuStep} The step
 */
const download = (id, why, { url, to }) => ({
  id,
  why,
  as: 'root',
  argv: ['curl', '-fsSL', '--proto', '=https', '-o', to, url],
});

const TOOLKIT_WHY = 'install the NVIDIA Container Toolkit';

/**
 * The steps that add NVIDIA's repository and install the container toolkit,
 * per distro family.
 *
 * @type {Record<DistroFamily, (pkg: string) => GpuStep[]>}
 */
const TOOLKIT_STEPS = {
  /**
   * Debian and Ubuntu: the signing key, the apt source, the package.
   *
   * @param {string} pkg - The package
   * @returns {GpuStep[]} The steps
   */
  debian: pkg => [
    download('toolkit-key', "add NVIDIA's signing key", {
      url: NVIDIA_TOOLKIT.gpgKey,
      to: NVIDIA_TOOLKIT.keyring,
    }),
    {
      id: 'toolkit-repo',
      why: "add NVIDIA's apt repository",
      as: 'root',
      file: {
        path: NVIDIA_TOOLKIT.aptList,
        content: `deb [signed-by=${NVIDIA_TOOLKIT.keyring}] ${NVIDIA_TOOLKIT.aptSource}\n`,
      },
    },
    {
      id: 'toolkit-update',
      why: 'refresh the package lists',
      as: 'root',
      argv: ['apt-get', 'update'],
    },
    {
      id: 'toolkit',
      why: TOOLKIT_WHY,
      as: 'root',
      argv: ['apt-get', 'install', '-y', pkg],
    },
  ],
  /**
   * Fedora and RHEL: the dnf repository, the package.
   *
   * @param {string} pkg - The package
   * @returns {GpuStep[]} The steps
   */
  rhel: pkg => [
    download('toolkit-repo', "add NVIDIA's dnf repository", {
      url: NVIDIA_TOOLKIT.rpmRepo,
      to: NVIDIA_TOOLKIT.yumRepo,
    }),
    {
      id: 'toolkit',
      why: TOOLKIT_WHY,
      as: 'root',
      argv: ['dnf', 'install', '-y', pkg],
    },
  ],
  /**
   * openSUSE and SLES: the zypper repository, the package. The repository
   * file is downloaded into place, so a second run overwrites it where
   * `zypper addrepo` would fail on the existing alias.
   *
   * @param {string} pkg - The package
   * @returns {GpuStep[]} The steps
   */
  suse: pkg => [
    download('toolkit-repo', "add NVIDIA's zypper repository", {
      url: NVIDIA_TOOLKIT.rpmRepo,
      to: NVIDIA_TOOLKIT.zyppRepo,
    }),
    {
      id: 'toolkit',
      why: TOOLKIT_WHY,
      as: 'root',
      argv: [
        'zypper',
        '--non-interactive',
        '--gpg-auto-import-keys',
        'install',
        pkg,
      ],
    },
  ],
  /**
   * Arch: the package, from extra.
   *
   * @param {string} pkg - The package
   * @returns {GpuStep[]} The steps
   */
  arch: pkg => [
    {
      id: 'toolkit',
      why: TOOLKIT_WHY,
      as: 'root',
      argv: ['pacman', '-S', '--needed', '--noconfirm', pkg],
    },
  ],
};

/**
 * The steps that install the container toolkit, or how to by hand on a
 * distro this does not know.
 *
 * @param {DistroFamily | null} family - The distro family
 * @returns {GpuStep[]} The steps
 */
const toolkitSteps = family =>
  family
    ? TOOLKIT_STEPS[family](NVIDIA_TOOLKIT.package)
    : [
        {
          id: 'toolkit',
          why: TOOLKIT_WHY,
          as: 'manual',
          text: `follow ${NVIDIA_TOOLKIT.docs}`,
        },
      ];

/**
 * The steps that point Docker at NVIDIA's runtime: the system daemon's
 * config, or for rootless Docker the user's own config plus the cgroup
 * setting rootless containers need. What is already set is left alone: a
 * Docker restart stops every running container, GPU jobs' included.
 *
 * @param {GpuHost} host - What was found
 * @param {GpuTarget} target - Whose Docker
 * @returns {GpuStep[]} The steps
 */
const runtimeSteps = (host, target) => {
  /** @type {GpuStep[]} */
  const steps = [];
  if (target.rootless && !host.noCgroups) {
    steps.push({
      id: 'no-cgroups',
      why: 'let rootless containers use the GPU without cgroup access',
      as: 'root',
      argv: [
        'nvidia-ctk',
        'config',
        '--set',
        'nvidia-container-cli.no-cgroups',
        '--in-place',
      ],
    });
  }

  if (target.runtimeConfigured) {
    return steps;
  }

  if (!target.rootless) {
    steps.push(
      {
        id: 'runtime',
        why: "register NVIDIA's runtime with Docker",
        as: 'root',
        argv: ['nvidia-ctk', 'runtime', 'configure', '--runtime=docker'],
      },
      {
        id: 'restart',
        why: 'restart Docker',
        as: 'root',
        argv: ['systemctl', 'restart', 'docker'],
      }
    );

    return steps;
  }

  /** @type {GpuStep['as']} */
  const as = target.self ? 'self' : 'user';
  steps.push(
    {
      id: 'runtime',
      why: `register NVIDIA's runtime with ${target.user}'s rootless Docker`,
      as,
      argv: [
        'nvidia-ctk',
        'runtime',
        'configure',
        '--runtime=docker',
        `--config=${target.home}/.config/docker/daemon.json`,
      ],
    },
    {
      id: 'restart',
      why: `restart ${target.user}'s rootless Docker`,
      as,
      argv: ['systemctl', '--user', 'restart', 'docker'],
    }
  );

  return steps;
};

/**
 * @typedef {object} VendorPlan
 * @property {GpuStep[]} prepare - Steps that need no Docker: the driver,
 * the toolkit, the device groups
 * @property {GpuStep[]} docker - Steps that configure Docker, after it is
 * installed
 * @property {string[]} notes - What to tell the user
 */

/**
 * The plan for an NVIDIA GPU.
 *
 * @param {GpuHost} host - What was found
 * @param {GpuTarget} target - Whose Docker
 * @returns {VendorPlan} The steps and notes
 */
const nvidiaPlan = (host, target) => {
  const prepare = [];
  const notes = [];
  if (!host.driverLoaded) {
    prepare.push(driverStep(host));
    notes.push(
      'the NVIDIA driver is not loaded: reboot after installing it, then run vespiary install gpu again'
    );
  }

  if (!host.toolkit) {
    prepare.push(...toolkitSteps(host.distro.family));
  }

  return { prepare, docker: runtimeSteps(host, target), notes };
};

/**
 * The plan for an AMD GPU: ROCm needs no runtime, only the driver and, for
 * rootless Docker, the device groups. Rootful Docker opens the devices
 * itself, so the user is left out of the groups and gets no GPU access
 * outside containers.
 *
 * @param {GpuHost} host - What was found
 * @param {GpuTarget} target - Whose Docker
 * @returns {VendorPlan} The steps and notes
 */
const amdPlan = (host, target) => {
  if (!host.driverLoaded) {
    return {
      prepare: [
        {
          id: 'amd-driver',
          why: 'install the amdgpu driver with ROCm support (/dev/kfd), then reboot',
          as: 'manual',
          text: `follow ${ROCM_DOCS}`,
        },
      ],
      docker: [],
      notes: [
        '/dev/kfd is missing: install the driver, reboot, then run vespiary install gpu again',
      ],
    };
  }

  if (!target.rootless) {
    return {
      prepare: [],
      docker: [],
      notes: [
        `rootful Docker opens /dev/kfd and /dev/dri itself, so ${target.user} stays out of their groups`,
      ],
    };
  }

  const missing = host.deviceGroups.filter(
    group => !target.userGroups.includes(group)
  );
  if (missing.length === 0) {
    return { prepare: [], docker: [], notes: [] };
  }

  return {
    prepare: [
      {
        id: 'device-groups',
        why: `let ${target.user}'s rootless Docker open /dev/kfd and /dev/dri (log in again after)`,
        as: 'root',
        argv: ['usermod', '-aG', missing.join(','), target.user],
      },
    ],
    docker: [],
    notes: [],
  };
};

/**
 * Plans what gives Docker containers this host's GPU. Root steps are run only
 * by root; everyone else gets them as commands to run.
 *
 * @param {GpuHost} host - What was found
 * @param {GpuTarget} target - Whose Docker, and this node's labels
 * @returns {GpuPlan} The plan
 */
export const planGpuInstall = (host, target) => {
  const plan = {
    host,
    user: target.user,
    rootless: target.rootless,
    /** @type {GpuStep[]} */
    steps: [],
    /** @type {string[]} */
    notes: [],
  };
  if (host.vendor === 'apple') {
    plan.notes.push(
      'Docker on macOS runs containers in a Linux VM that gets no GPU: Apple GPUs cannot be given to containers. ' +
        'Run GPU work natively (Metal, MLX) instead.'
    );

    return plan;
  }

  if (host.platform !== 'linux') {
    plan.notes.push(
      'GPU access for containers is set up on Linux only. On Windows, Docker Desktop with WSL 2 passes NVIDIA GPUs ' +
        'through: run this inside the WSL distribution.'
    );

    return plan;
  }

  if (!host.vendor) {
    plan.notes.push('no NVIDIA or AMD GPU found');

    return plan;
  }

  const vendorPlan =
    host.vendor === 'nvidia' ? nvidiaPlan(host, target) : amdPlan(host, target);
  // Docker comes after what doesn't need it: a manual step stops the rest
  // of the plan, and root can install the driver and toolkit meanwhile.
  plan.steps.push(...vendorPlan.prepare);
  if (!host.docker.installed) {
    plan.steps.push({
      id: 'docker',
      why: 'install Docker Engine (rootless for the agent user is safest)',
      as: 'manual',
      text: `follow ${DOCKER_INSTALL_DOCS}`,
    });
  }

  plan.steps.push(...vendorPlan.docker);
  plan.notes.push(...vendorPlan.notes);
  if (target.agentUser && !target.rootless) {
    plan.notes.push(
      `${target.user}'s jobs cannot reach the system's rootful Docker without the docker group, which makes them root: ` +
        'give it a rootless Docker (docs/deployment/bare-metal.md#docker-for-jobs) and use --docker rootless'
    );
  }

  if (!target.labels.includes(GPU_LABEL)) {
    plan.notes.push(
      `add the ${GPU_LABEL} label to this node (cluster.labels in config.yaml or VESPIARY_NODE_LABELS) and ` +
        'restart the daemon, so GPU jobs run here. A satellite that has joined also needs ' +
        '`vespiary nodes labels` on the primary'
    );
  }

  return plan;
};
