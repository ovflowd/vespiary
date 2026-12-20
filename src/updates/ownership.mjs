import { z } from 'zod';

import { minimalEnv } from '#core/process.mjs';

import { QUERY_TIMEOUT_MS } from './constants.mjs';
import { queryPackage } from './system.mjs';
import { stateOf } from './versions.mjs';

/** @import { PackageManager, UpdatesDeps, UpdateItem } from './types.d.ts' */

/**
 * @typedef {{ manager: PackageManager | 'brew', name: string, installed: string | null, candidate: string | null, command: string, newer?: boolean }} Owner
 * @typedef {Owner | { manager: 'brew', name: string, unverified: true } | { manager: PackageManager, unverified: true }} Ownership
 */

/**
 * Where a binary really lives, or the path itself when it cannot be resolved.
 *
 * @param {UpdatesDeps} deps - The system
 * @param {string} path - The binary
 * @returns {Promise<string>} The resolved path
 */
export const resolved = async (deps, path) => {
  try {
    const real = await deps.realpath(path);

    return real;
  } catch {
    return path;
  }
};

const docs = new Map([
  ['agent:claude', 'https://code.claude.com/docs/en/setup'],
  ['agent:codex', 'https://developers.openai.com/codex/cli/'],
  ['system:ollama', 'https://docs.ollama.com/faq#how-do-i-update-ollama'],
  ['system:node', 'https://nodejs.org/en/download'],
]);

/**
 * Vendor instructions for a component without a safe update command.
 *
 * @param {string} id - Component id
 * @returns {string} The documentation URL
 */
export const updateDocs = id =>
  docs.get(id) ??
  'https://github.com/ovflowd/vespiary/blob/main/docs/updates.md';

const packageVersion = z
  .string()
  .max(128)
  .regex(/^[0-9A-Za-z.+~:_^-]+$/);
const packageName = /^[a-zA-Z0-9][a-zA-Z0-9.+_@-]*$/;
const brewInfo = z.object({
  formulae: z.array(
    z.object({ versions: z.object({ stable: packageVersion }) })
  ),
  casks: z.array(z.object({ version: packageVersion })),
});

/**
 * Read the local package database without refreshing it as the daemon.
 *
 * @param {UpdatesDeps} deps - The system
 * @param {string[]} argv - The query
 * @returns {Promise<string | null>} The answer, null on failure
 */
const query = async (deps, [binary = '', ...args]) => {
  const result = await deps.run(binary, args, {
    env: { ...minimalEnv(deps.env), LC_ALL: 'C', HOMEBREW_NO_AUTO_UPDATE: '1' },
    timeoutMs: QUERY_TIMEOUT_MS,
  });
  return result.code === 0 ? result.stdout.trim() : null;
};

/**
 * Check a cask's installed versions or a formula's files. A Node keg
 * can also include global packages that npm added to its prefix.
 *
 * @param {UpdatesDeps} deps - The system
 * @param {{flag: string, name: string, installed: string}} pkg - Keg or cask
 * @param {string} real - Resolved executable
 * @returns {Promise<boolean | undefined>} Whether it belongs to the package,
 * or undefined if Homebrew could not answer
 */
const brewOwns = async (deps, { flag, name, installed }, real) => {
  if (flag === '--cask') {
    const list = await query(deps, ['brew', 'list', flag, '--versions', name]);
    return list?.split(/\s+/).includes(installed);
  }
  const node = name === 'node' || name.startsWith('node@');
  if (node && real.includes('/lib/node_modules/')) {
    return false;
  }
  const files = await query(deps, ['brew', 'list', flag, name]);
  return files?.split('\n').includes(real);
};

/**
 * Verify the keg or cask a Homebrew link points into.
 *
 * @param {UpdatesDeps} deps - The system
 * @param {string} real - Resolved executable
 * @returns {Promise<Ownership | null>} The Homebrew ownership result
 */
const brewOwner = async (deps, real) => {
  const [, store, name, installed] =
    /\/(Cellar|Caskroom)\/([^/]+)\/([^/]+)\//.exec(real) ?? [];
  if (
    !name ||
    !installed ||
    !packageVersion.safeParse(installed).success ||
    !packageName.test(name)
  ) {
    return null;
  }
  const flag = store === 'Cellar' ? '--formula' : '--cask';
  const owns = await brewOwns(deps, { flag, name, installed }, real);
  if (owns === undefined) {
    return { manager: 'brew', name, unverified: true };
  }
  if (!owns) {
    return null;
  }
  const info = await query(deps, ['brew', 'info', '--json=v2', flag, name]);
  let candidate = null;
  if (info) {
    try {
      const data = brewInfo.parse(JSON.parse(info));
      candidate =
        data.formulae[0]?.versions.stable ?? data.casks[0]?.version ?? null;
    } catch {
      // The installed keg still identifies the owner when metadata is offline.
    }
  }
  return {
    manager: 'brew',
    name,
    installed,
    candidate,
    command: `brew upgrade ${flag} ${name}`,
  };
};

/**
 * Epochs and distro revisions follow the manager's ordering, not semver.
 *
 * @param {UpdatesDeps} deps - The system
 * @param {PackageManager} manager - The package manager
 * @param {{installed:string,candidate:string|null} | null} found - Package versions
 * @returns {Promise<boolean | undefined>} Whether the candidate is newer, if known
 */
const newerPackage = async (deps, manager, found) => {
  if (!found?.candidate || found.candidate === found.installed) {
    return false;
  }
  const { candidate, installed } = found;
  if (manager === 'dnf') {
    return true;
  }
  if (manager === 'pacman') {
    const order = await query(deps, ['vercmp', candidate, installed]);
    return order ? Number(order) > 0 : undefined;
  }
  if (manager === 'apt') {
    const dpkg = await deps.which('dpkg', deps.env);
    if (dpkg) {
      const result = await deps.run(
        dpkg,
        ['--compare-versions', candidate, 'gt', installed],
        {
          env: { ...minimalEnv(deps.env), LC_ALL: 'C' },
          timeoutMs: QUERY_TIMEOUT_MS,
        }
      );
      return result.code === 0;
    }
  }
  return undefined;
};

/**
 * Only exit 1 with no matches confirms an unowned file. Diversions can
 * add several lines before the package and its optional architecture.
 *
 * @param {UpdatesDeps} deps - The system
 * @param {string} file - The exact path to check
 * @returns {Promise<string | null | undefined>} The package, null if unowned,
 * or undefined if ownership is uncertain
 */
const dpkgOwner = async (deps, file) => {
  const { code, stdout } = await deps.run('dpkg-query', ['-S', file], {
    env: { ...minimalEnv(deps.env), LC_ALL: 'C' },
    timeoutMs: QUERY_TIMEOUT_MS,
  });
  if (code === 1 && !stdout.trim()) {
    return null;
  }
  if (code !== 0) {
    return undefined;
  }
  /** @type {Set<string>} */
  const owners = new Set();
  for (const line of stdout.split('\n')) {
    const [, name, path] = /^([^:\s]+)(?::[\w-]+)?: (.+)$/.exec(line) ?? [];
    if (path === file && name && packageName.test(name)) {
      owners.add(name);
    }
  }
  return owners.size === 1 ? [...owners][0] : undefined;
};

/**
 * Look up one literal path, avoiding dpkg-query's pattern matching.
 *
 * @param {UpdatesDeps} deps - The system
 * @param {PackageManager} manager - The package manager
 * @param {string} file - The launcher or its target
 * @returns {Promise<string | null | undefined>} The package, null for no
 * match, or undefined for an inconclusive lookup
 */
const fileOwner = async (deps, manager, file) => {
  if (!file.startsWith('/')) {
    return null;
  }
  if (manager === 'apt') {
    return /[*?[\\]/.test(file) ? undefined : dpkgOwner(deps, file);
  }
  const pacman = manager === 'pacman';
  const { code, stdout, stderr } = await deps.run(
    pacman ? 'pacman' : 'rpm',
    pacman ? ['-Qoq', file] : ['-qf', '--queryformat', '%{NAME}', file],
    {
      env: { ...minimalEnv(deps.env), LC_ALL: 'C' },
      timeoutMs: QUERY_TIMEOUT_MS,
    }
  );
  const output = stdout.trim();
  if (code === 0 && packageName.test(output)) {
    return output;
  }
  // Both managers also use exit 1 for failures opening the package database.
  const noOwner = pacman
    ? !output && stderr.trim() === `error: No package owns ${file}`
    : !stderr.trim() && output === `file ${file} is not owned by any package`;
  return code === 1 && noOwner ? null : undefined;
};

/**
 * Check both the launcher and its target. A distro can own even a global
 * node_modules tree, which npm must leave alone.
 *
 * @param {UpdatesDeps} deps - The system
 * @param {{manager: PackageManager | null, container:boolean}} host - System details
 * @param {string} path - Launcher
 * @param {string} real - Resolved executable
 * @returns {Promise<Ownership | null>} The ownership result, if any
 */
export const packageOwner = async (
  deps,
  { manager, container },
  path,
  real
) => {
  if (container) {
    return null;
  }
  const brew = await brewOwner(deps, real);
  if (brew || !manager) {
    return brew;
  }
  let unverified = false;
  for (const file of new Set([path, real])) {
    const name = await fileOwner(deps, manager, file);
    if (!name) {
      unverified ||= name === undefined;
      continue;
    }
    const found = await queryPackage(deps, manager, [name]);
    const newer = await newerPackage(deps, manager, found);
    const command = {
      apt: `sudo apt install --only-upgrade ${name}`,
      pacman: `sudo pacman -Syu ${name}`,
      dnf: `sudo dnf upgrade ${name}`,
    }[manager];
    return {
      manager,
      newer,
      name,
      command,
      installed: found?.installed ?? null,
      candidate: found?.candidate ?? null,
    };
  }
  return unverified ? { manager, unverified: true } : null;
};

const ownershipNotes = {
  apt: 'Could not verify Debian package ownership. Check dpkg-query -S for this path and retry.',
  pacman:
    'Could not verify pacman package ownership. Check pacman -Qoq for this path and retry.',
  dnf: 'Could not verify RPM package ownership. Check rpm -qf for this path and retry.',
};

/**
 * Compare package revisions separately from the vendor's release.
 *
 * @param {Ownership} owner - The ownership result
 * @param {string | null} version - Binary version
 * @param {string | null} upstream - Latest vendor release
 * @returns {Pick<UpdateItem,'state'|'installed'|'latest'|'source'|'command'|'note'|'applicable'|'install'>} Package details
 */
export const packageUpdate = (owner, version, upstream) => {
  if ('unverified' in owner) {
    return {
      install: 'other',
      applicable: false,
      source: owner.manager,
      command: null,
      installed: version,
      latest: null,
      state: 'unknown',
      note:
        owner.manager === 'brew'
          ? `Could not verify Homebrew ownership of ${owner.name}. Check brew list and retry.`
          : ownershipNotes[owner.manager],
    };
  }
  const { manager, name, command, candidate, installed } = owner;
  const newer =
    owner.newer ??
    (installed &&
      candidate &&
      candidate.localeCompare(installed, 'en', { numeric: true }) > 0);
  const behind = stateOf(version, upstream) === 'outdated';
  const waiting = !newer && behind;
  /** @type {UpdateItem['state']} */
  let state = candidate ? 'current' : 'unknown';
  if (waiting) {
    state = 'waiting';
  } else if (newer) {
    state = 'outdated';
  }
  const note = [
    `${manager} owns ${name}. ${manager === 'brew' ? 'Run Homebrew as its owner.' : 'Upgrading requires root.'}`,
    candidate
      ? `Latest in your package manager: ${candidate}.`
      : 'Package candidate unknown. Refresh the package lists.',
    behind ? `Upstream: ${upstream}.` : null,
    waiting ? 'Waiting for the distro package.' : null,
  ];
  return {
    install: 'package',
    applicable: false,
    source: `${manager} ${name}`,
    command,
    installed: installed ?? version,
    latest: candidate,
    state,
    note: note.filter(Boolean).join(' '),
  };
};
