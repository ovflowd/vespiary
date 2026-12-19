import { z } from 'zod';

import { minimalEnv } from '#core/process.mjs';

import { QUERY_TIMEOUT_MS } from './constants.mjs';
import { queryPackage } from './system.mjs';
import { stateOf } from './versions.mjs';

/** @import { PackageManager, UpdatesDeps, UpdateItem } from './types.d.ts' */

/**
 * @typedef {{ manager: PackageManager | 'brew', name: string, installed: string | null, candidate: string | null, command: string, newer?: boolean }} Owner
 * @typedef {Owner | { manager: 'brew', name: string, unverified: true }} Ownership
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
 * Extract the package name without dpkg's optional architecture suffix.
 *
 * @param {string | null} output - The dpkg-query answer
 * @returns {string | undefined} The owning package, if found
 */
const dpkgOwner = output =>
  /^([^:\s]+)(?::[\w-]+)?: (.+)$/.exec(output ?? '')?.[1];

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
  for (const file of new Set([path, real])) {
    if (!file.startsWith('/') || /[*?[\\]/.test(file)) {
      continue;
    }
    const output = await query(
      deps,
      {
        apt: ['dpkg-query', '-S', file],
        pacman: ['pacman', '-Qoq', file],
        dnf: ['rpm', '-qf', '--queryformat', '%{NAME}', file],
      }[manager]
    );
    const name = manager === 'apt' ? dpkgOwner(output) : output;
    if (!name || !packageName.test(name)) {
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
  return null;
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
      source: 'brew',
      command: null,
      installed: version,
      latest: null,
      state: 'unknown',
      note: `Could not verify Homebrew ownership of ${owner.name}. Check brew list and retry.`,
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
