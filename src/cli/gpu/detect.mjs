import { readFile, stat } from 'node:fs/promises';

import { pathExists } from '#core/fs.mjs';
import { minimalEnv, runCommand } from '#core/process.mjs';

import {
  DISTRO_FAMILIES,
  GPU_DETECT_TIMEOUT_MS,
  NVIDIA_TOOLKIT,
} from '../constants.mjs';

/** @import { CommandResult } from '#core/types.d.ts' */
/** @import { DistroFamily, GpuHost } from '../types.d.ts' */

/**
 * @typedef {object} DetectDeps
 * @property {NodeJS.ProcessEnv} env - The environment commands run in
 * @property {NodeJS.Platform} [platform] - The platform, for tests
 * @property {(path: string) => Promise<boolean>} [exists] - Checks a path
 * @property {(path: string) => Promise<string | null>} [readText] - Reads a
 * file, null when it is missing
 * @property {(path: string) => Promise<number | null>} [groupOf] - The gid
 * that owns a path, null when it is missing
 */

/** lspci's classes for a GPU. */
const GPU_CLASS = /VGA compatible controller|3D controller|Display controller/;
const NVIDIA_PCI = /NVIDIA/i;
const AMD_PCI = /Advanced Micro Devices|\bAMD\b|\bATI\b/;

/**
 * Runs a detection command, never for long.
 *
 * @param {string} command - The executable
 * @param {string[]} args - Its arguments
 * @param {NodeJS.ProcessEnv} env - The environment
 * @returns {Promise<CommandResult>} How it went
 */
const probe = (command, args, env) =>
  runCommand(command, args, {
    env: minimalEnv(env),
    timeoutMs: GPU_DETECT_TIMEOUT_MS,
  });

/**
 * A file's text, or null when it cannot be read. Follows links:
 * /etc/os-release is usually one.
 *
 * @param {string} path - The file
 * @returns {Promise<string | null>} The text
 */
const readOrNull = async path => {
  try {
    const text = await readFile(path, 'utf8');

    return text;
  } catch {
    return null;
  }
};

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
 * One key of /etc/os-release, unquoted.
 *
 * @param {string} text - The file
 * @param {string} key - The key
 * @returns {string | null} Its value
 */
const osReleaseValue = (text, key) => {
  const match = new RegExp(`^${key}=(.*)$`, 'm').exec(text);

  return match ? match[1].trim().replaceAll(/^["']|["']$/g, '') : null;
};

/**
 * The distro and the family whose packages it takes, from /etc/os-release.
 *
 * @param {string | null} text - The file, if it exists
 * @returns {GpuHost['distro']} The distro
 */
export const parseOsRelease = text => {
  if (!text) {
    return { id: null, family: null };
  }

  const id = osReleaseValue(text, 'ID');
  const like = (osReleaseValue(text, 'ID_LIKE') ?? '').split(/\s+/);
  const names = [id ?? '', ...like];
  /** @type {Record<string, DistroFamily>} */
  const families = {
    debian: 'debian',
    ubuntu: 'debian',
    rhel: 'rhel',
    fedora: 'rhel',
    centos: 'rhel',
    suse: 'suse',
    opensuse: 'suse',
    sles: 'suse',
    arch: 'arch',
  };
  const family =
    names
      .map(name => families[name] ?? families[name.split('-')[0]])
      .find(Boolean) ?? null;

  return {
    id,
    family: family && DISTRO_FAMILIES.includes(family) ? family : null,
  };
};

/**
 * The GPUs lspci lists, by vendor.
 *
 * @param {string} text - lspci's output
 * @returns {{ nvidia: string[], amd: string[] }} The device lines
 */
export const parseLspci = text => {
  const lines = text
    .split('\n')
    .filter(line => GPU_CLASS.test(line))
    .map(line => line.replace(/^\S+\s+/, '').trim());

  return {
    nvidia: lines.filter(line => NVIDIA_PCI.test(line)),
    amd: lines.filter(line => !NVIDIA_PCI.test(line) && AMD_PCI.test(line)),
  };
};

/**
 * What nvidia-smi says of the GPUs and the driver, when it answers.
 *
 * @param {NodeJS.ProcessEnv} env - The environment
 * @returns {Promise<{ gpus: string[], version: string | null } | null>} The
 * GPU names and the driver version, or null
 */
const nvidiaSmi = async env => {
  const result = await probe(
    'nvidia-smi',
    ['--query-gpu=name,driver_version', '--format=csv,noheader'],
    env
  );
  if (result.code !== 0) {
    return null;
  }

  const rows = result.stdout
    .split('\n')
    .map(line => line.split(',').map(part => part.trim()))
    .filter(([name]) => name);

  return {
    gpus: rows.map(([name]) => name),
    version: rows[0]?.[1] ?? null,
  };
};

/**
 * Whether Docker answers for this user, and whether it is rootless.
 *
 * @param {NodeJS.ProcessEnv} env - The environment
 * @returns {Promise<GpuHost['docker']>} What was found
 */
const dockerState = async env => {
  const result = await probe(
    'docker',
    ['info', '--format', '{{json .SecurityOptions}}'],
    env
  );
  if (result.errorCode === 'ENOENT') {
    return { installed: false, rootless: null };
  }

  if (result.code !== 0) {
    return { installed: true, rootless: null };
  }

  return { installed: true, rootless: result.stdout.includes('rootless') };
};

/**
 * The names of the groups that own AMD's device nodes, which a rootless
 * Docker's user must be in.
 *
 * @param {DetectDeps} deps - How to look
 * @returns {Promise<string[]>} The group names
 */
const amdDeviceGroups = async deps => {
  const groupOf = deps.groupOf ?? gidOrNull;
  const gids = new Set();
  for (const path of ['/dev/kfd', '/dev/dri/renderD128']) {
    const gid = await groupOf(path);
    if (gid !== null && gid !== 0) {
      gids.add(gid);
    }
  }

  const names = [];
  for (const gid of gids) {
    const result = await probe('getent', ['group', String(gid)], deps.env);
    const name = result.code === 0 ? result.stdout.split(':')[0] : '';
    if (name) {
      names.push(name);
    }
  }

  return names;
};

/** The no-cgroups line `nvidia-ctk config --set` writes, uncommented. */
const NO_CGROUPS = /^\s*no-cgroups\s*=\s*true\s*$/m;

/**
 * What an NVIDIA host has: its GPUs, the driver, the toolkit and whether its
 * config already has no-cgroups.
 *
 * @param {DetectDeps} deps - How to look
 * @param {{ smi: { gpus: string[], version: string | null } | null, pci:
 * string[] }} found - What nvidia-smi and lspci said
 * @returns {Promise<Partial<GpuHost>>} The fields
 */
const nvidiaHost = async (deps, { smi, pci }) => {
  const ctk = await probe('nvidia-ctk', ['--version'], deps.env);
  const config = await (deps.readText ?? readOrNull)(NVIDIA_TOOLKIT.ctkConfig);

  return {
    vendor: 'nvidia',
    gpus: smi?.gpus ?? pci,
    driverLoaded: Boolean(smi),
    driverVersion: smi?.version ?? null,
    toolkit: ctk.code === 0,
    noCgroups: NO_CGROUPS.test(config ?? ''),
  };
};

/**
 * What an AMD host has: its GPUs, the driver, and the device groups.
 *
 * @param {DetectDeps} deps - How to look
 * @param {{ kfd: boolean, pci: string[] }} found - Whether /dev/kfd exists,
 * and what lspci said
 * @returns {Promise<Partial<GpuHost>>} The fields
 */
const amdHost = async (deps, { kfd, pci }) => {
  let deviceGroups = /** @type {string[]} */ ([]);
  if (kfd) {
    deviceGroups = await amdDeviceGroups(deps);
  }

  return { vendor: 'amd', gpus: pci, driverLoaded: kfd, deviceGroups };
};

/**
 * Finds the GPU, its driver, the distro, Docker and NVIDIA's toolkit. Never
 * throws: what it cannot find is null or false.
 *
 * @param {DetectDeps} deps - The environment, and fakes for tests
 * @returns {Promise<GpuHost>} What was found
 */
export const detectGpuHost = async deps => {
  const platform = deps.platform ?? process.platform;
  /** @type {GpuHost} */
  const host = {
    platform,
    vendor: platform === 'darwin' ? 'apple' : null,
    gpus: [],
    driverLoaded: false,
    driverVersion: null,
    distro: { id: null, family: null },
    docker: { installed: false, rootless: null },
    toolkit: false,
    noCgroups: false,
    deviceGroups: [],
  };
  if (platform !== 'linux') {
    return host;
  }

  const readText = deps.readText ?? readOrNull;
  const exists = deps.exists ?? pathExists;
  const osRelease = await readText('/etc/os-release');
  host.distro = parseOsRelease(osRelease);
  host.docker = await dockerState(deps.env);

  const smi = await nvidiaSmi(deps.env);
  const lspci = await probe('lspci', [], deps.env);
  const pci = parseLspci(lspci.code === 0 ? lspci.stdout : '');
  const kfd = await exists('/dev/kfd');
  if (smi || pci.nvidia.length > 0) {
    const nvidia = await nvidiaHost(deps, { smi, pci: pci.nvidia });
    Object.assign(host, nvidia);
  } else if (kfd || pci.amd.length > 0) {
    const amd = await amdHost(deps, { kfd, pci: pci.amd });
    Object.assign(host, amd);
  }

  return host;
};
