import { minimalEnv } from '#core/process.mjs';
import { shellJoin } from '#core/shell.mjs';

import {
  MANAGER_BINARIES,
  PACKAGE_MANAGERS,
  QUERY_TIMEOUT_MS,
} from './constants.mjs';

/** @import { PackageManager, UpdatesDeps } from './types.d.ts' */

/**
 * Stage a tarball in a fresh directory and verify its exact manifest entry.
 * @param {string} base - The release download URL
 * @param {string} tarball - The expected release asset name
 * @param {string} sums - The downloaded checksum manifest
 */
export const tarballDownloadSteps = (base, tarball, sums) => [
  'work=$(mktemp -d)',
  'cd "$work"',
  shellJoin(['curl', '-fsSLO', `${base}/${tarball}`]),
  shellJoin(['curl', '-fsSLO', `${base}/${sums}`]),
  `${shellJoin(['awk', '-v', `file=${tarball}`, 'substr($0, 67) == file', sums])} | sha256sum --check --strict`,
];

/**
 * The first package manager found on PATH.
 *
 * @param {UpdatesDeps} deps - The system
 * @returns {Promise<PackageManager | null>} The manager, or null
 */
export const findPackageManager = async deps => {
  for (const manager of PACKAGE_MANAGERS) {
    const path = await deps.which(MANAGER_BINARIES[manager], deps.env);

    if (path) {
      return manager;
    }
  }

  return null;
};

/**
 * Whether this process runs in a container (Docker, Podman or a pod), where
 * the image, not the daemon, owns system packages and Vespiary itself.
 *
 * @param {Pick<UpdatesDeps, 'env' | 'exists'>} deps - The system
 * @returns {Promise<boolean>} True in a container
 */
export const inContainer = async deps => {
  if (deps.env.KUBERNETES_SERVICE_HOST) {
    return true;
  }

  const docker = await deps.exists('/.dockerenv');
  const podman = await deps.exists('/run/.containerenv');

  return docker || podman;
};

/**
 * The value of a `Key: value` line in a package manager's output.
 *
 * @param {string} output - The output
 * @param {string} key - The key, such as `Candidate`
 * @returns {string | null} The value, null when missing or `(none)`
 */
const field = (output, key) => {
  const pattern = new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, 'm');
  const value = pattern.exec(output)?.[1]?.trim();

  return value && value !== '(none)' ? value : null;
};

/**
 * The environment of a package query: the daemon's without secrets, in the C
 * locale so the `Key: value` lines are in English.
 *
 * @param {UpdatesDeps} deps - The system
 * @returns {NodeJS.ProcessEnv} The environment
 */
const queryEnv = deps => ({ ...minimalEnv(deps.env), LC_ALL: 'C' });

/**
 * Installed and candidate versions of a Debian package, from the local
 * package lists (no root, no network; as fresh as the last `apt-get update`).
 *
 * @param {UpdatesDeps} deps - The system
 * @param {string} name - The package
 * @returns {Promise<{ installed: string | null, candidate: string | null }>}
 * The versions
 */
const aptQuery = async (deps, name) => {
  const result = await deps.run('apt-cache', ['policy', name], {
    env: queryEnv(deps),
    timeoutMs: QUERY_TIMEOUT_MS,
  });

  if (result.code !== 0) {
    return { installed: null, candidate: null };
  }

  return {
    installed: field(result.stdout, 'Installed'),
    candidate: field(result.stdout, 'Candidate'),
  };
};

/**
 * Installed and sync-database versions of an Arch package.
 *
 * @param {UpdatesDeps} deps - The system
 * @param {string} name - The package
 * @returns {Promise<{ installed: string | null, candidate: string | null }>}
 * The versions
 */
const pacmanQuery = async (deps, name) => {
  const options = { env: queryEnv(deps), timeoutMs: QUERY_TIMEOUT_MS };
  const local = await deps.run('pacman', ['-Q', name], options);

  if (local.code !== 0) {
    return { installed: null, candidate: null };
  }

  const remote = await deps.run('pacman', ['-Si', name], options);

  return {
    installed: local.stdout.trim().split(/\s+/)[1] ?? null,
    candidate: remote.code === 0 ? field(remote.stdout, 'Version') : null,
  };
};

/**
 * Read available RPM upgrades only from the local dnf cache.
 *
 * @param {UpdatesDeps} deps - The system
 * @param {string} name - The package
 * @returns {Promise<{ installed: string | null, candidate: string | null }>}
 * The versions
 */
const rpmQuery = async (deps, name) => {
  const result = await deps.run(
    'rpm',
    ['-q', '--queryformat', '%{VERSION}-%{RELEASE}', name],
    { env: queryEnv(deps), timeoutMs: QUERY_TIMEOUT_MS }
  );

  if (result.code !== 0) {
    return { installed: null, candidate: null };
  }
  const upgrades = await deps.run(
    'dnf',
    [
      '--cacheonly',
      '--quiet',
      'repoquery',
      '--upgrades',
      '--latest-limit=1',
      '--queryformat',
      '%{version}-%{release}',
      name,
    ],
    { env: queryEnv(deps), timeoutMs: QUERY_TIMEOUT_MS }
  );
  const candidate = upgrades.stdout.trim();
  return {
    installed: result.stdout.trim(),
    candidate:
      upgrades.code === 0 && /^[a-zA-Z0-9._+~^-]{1,128}$/.test(candidate)
        ? candidate
        : null,
  };
};

const QUERIES = { apt: aptQuery, pacman: pacmanQuery, dnf: rpmQuery };

/**
 * The first of a tool's package names the manager has installed, with its
 * installed and candidate versions.
 *
 * @param {UpdatesDeps} deps - The system
 * @param {PackageManager} manager - The package manager
 * @param {readonly string[]} names - Package names to try
 * @returns
 * {Promise<{ name: string, installed: string, candidate: string | null } | null>}
 * The package, or null when the manager did not install the tool
 */
export const queryPackage = async (deps, manager, names) => {
  for (const name of names) {
    const found = await QUERIES[manager](deps, name);

    if (found.installed) {
      return { name, installed: found.installed, candidate: found.candidate };
    }
  }

  return null;
};

/**
 * The command that upgrades packages, for the owner to run: Vespiary never
 * runs it, because it needs root. Arch does not support partial upgrades, so
 * pacman upgrades the whole system.
 *
 * @param {PackageManager} manager - The package manager
 * @param {string[]} names - The packages
 * @returns {string} The command
 */
export const upgradeCommand = (manager, names) => {
  const list = names.join(' ');

  switch (manager) {
    case 'apt':
      return `sudo apt-get update && sudo apt-get install --only-upgrade -y ${list}`;
    case 'pacman':
      return 'sudo pacman -Syu';
    default:
      return `sudo dnf upgrade -y ${list}`;
  }
};

/**
 * The command that installs a missing tool, for the owner to run.
 *
 * @param {PackageManager} manager - The package manager
 * @param {readonly string[]} names - The tool's package names; the first is
 * installed
 * @returns {string} The command
 */
export const installCommand = (manager, names) => {
  const name = names[0] ?? '';

  switch (manager) {
    case 'apt':
      return `sudo apt-get install -y ${name}`;
    case 'pacman':
      return `sudo pacman -S ${name}`;
    default:
      return `sudo dnf install -y ${name}`;
  }
};

/**
 * The command that restarts the daemon, after its package or its Node.js
 * changed on disk.
 *
 * @param {string} home - The data folder
 * @returns {string} The command
 */
export const restartCommand = home =>
  home.startsWith('/var/lib/')
    ? 'sudo systemctl restart vespiary'
    : 'systemctl --user restart vespiary';
