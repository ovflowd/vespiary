import { minimalEnv } from '#core/process.mjs';

import { QUERY_TIMEOUT_MS } from './constants.mjs';
import { cachedLatest, nodeLatest } from './latest.mjs';
import { installCommand, queryPackage, upgradeCommand } from './system.mjs';
import { extractVersion, stateOf } from './versions.mjs';

/**
 * @import { SYSTEM_TOOLS } from './constants.mjs'
 * @import {
 *   PackageManager,
 *   ScanContext,
 *   UpdateItem,
 *   UpdatesDeps,
 * } from './types.d.ts'
 */

/**
 * The version line a binary prints.
 *
 * @param {UpdatesDeps} deps - The system
 * @param {string} path - The binary
 * @param {readonly string[]} args - Its version arguments
 * @param {NodeJS.ProcessEnv} env - Its environment
 * @returns {Promise<string | null>} The version number, or null
 */
export const binaryVersion = async (deps, path, args, env) => {
  const result = await deps.run(path, [...args], {
    env,
    timeoutMs: QUERY_TIMEOUT_MS,
  });

  if (result.code !== 0) {
    return null;
  }

  return extractVersion(result.stdout || result.stderr);
};

/**
 * @typedef {(typeof SYSTEM_TOOLS)[number]} SystemTool
 * @typedef {{ container: boolean, manager: PackageManager | null }} Host
 * @typedef {Pick<UpdateItem, 'id' | 'kind' | 'label' | 'path' | 'applicable'>}
 * ItemBase
 */

/**
 * A system tool that is not on PATH, with the command that installs it.
 *
 * @param {ItemBase} base - The item's identity
 * @param {SystemTool} tool - The tool
 * @param {Host} host - Whether this is a container, and its package manager
 * @returns {UpdateItem} The item
 */
const missingTool = (base, tool, host) => ({
  ...base,
  installed: null,
  latest: null,
  source: host.manager,
  state: 'missing',
  install: 'none',
  command:
    host.manager && !host.container
      ? installCommand(host.manager, tool.packages[host.manager])
      : null,
  note: host.container ? 'not in the image' : null,
});

/**
 * A system tool installed by the package manager: the manager's installed and
 * candidate versions, and the upgrade command.
 *
 * @param {ItemBase} base - The item's identity
 * @param {PackageManager} manager - The package manager
 * @param {{ name: string, installed: string, candidate: string | null }}
 * found - The package
 * @returns {UpdateItem} The item
 */
const packagedTool = (base, manager, found) => {
  const refresh =
    manager === 'dnf' ? 'run dnf check-update' : 'refresh the package lists';

  return {
    ...base,
    installed: found.installed,
    latest: found.candidate,
    source: manager,
    state: stateOf(found.installed, found.candidate, { exact: true }),
    install: 'package',
    command: upgradeCommand(manager, [found.name]),
    note: found.candidate
      ? null
      : `${manager} knows no candidate version: ${refresh}`,
  };
};

/**
 * Node.js installed outside a package manager (nvm, fnm, a tarball): the
 * newest release of its major line from nodejs.org.
 *
 * @param {ScanContext} scan - The scan
 * @param {ItemBase} base - The item's identity
 * @param {string | null} version - The running version
 * @returns {Promise<UpdateItem>} The item
 */
const unmanagedNode = async (scan, base, version) => {
  const major = Number(version?.split('.')[0] ?? 0);
  const latest = await cachedLatest(
    scan.latest,
    { key: `node:${major}`, now: scan.now, force: scan.force },
    () => nodeLatest(scan.deps, major)
  );

  return {
    ...base,
    installed: version,
    latest: latest.version,
    source: `nodejs.org v${major}`,
    state: stateOf(version, latest.version),
    install: 'other',
    command: null,
    note: 'not from a package manager: update it the way you installed it (nvm, fnm, a tarball)',
  };
};

/**
 * A tool whose latest version Vespiary cannot tell: in the image, or from an
 * unknown source.
 *
 * @param {ItemBase} base - The item's identity
 * @param {string | null} version - The installed version
 * @param {boolean} container - Whether this is a container
 * @returns {UpdateItem} The item
 */
const untrackedTool = (base, version, container) => ({
  ...base,
  installed: version,
  latest: null,
  source: null,
  state: stateOf(version, null),
  install: container ? 'image' : 'other',
  command: null,
  note: container
    ? 'part of the container image: a newer Vespiary image brings it'
    : 'not from a known package manager',
});

/**
 * Where a system tool is: Node.js is the running binary, the rest are looked
 * up on PATH.
 *
 * @param {UpdatesDeps} deps - The system
 * @param {SystemTool} tool - The tool
 * @returns {Promise<string | null>} Its path, or null
 */
const toolPath = async (deps, tool) => {
  if (!tool.binary) {
    return deps.execPath;
  }

  const path = await deps.which(tool.binary, deps.env);

  return path;
};

/**
 * Whether a binary is where distribution packages install theirs: under
 * `/usr` or `/bin`, not `/usr/local`, `/opt` or a home. A Node.js from nvm must
 * not be read as the distribution's `nodejs` package.
 *
 * @param {UpdatesDeps} deps - The system
 * @param {string} path - The binary
 * @returns {Promise<boolean>} True when a package manager may own it
 */
const packageManaged = async (deps, path) => {
  let real = path;

  try {
    real = await deps.realpath(path);
  } catch {
    // A path that does not resolve is judged as it is.
  }

  return (
    /^\/(?:usr\/)?s?bin\//.test(real) ||
    (real.startsWith('/usr/') && !real.startsWith('/usr/local/'))
  );
};

/**
 * One system tool: its version from the package manager that installed it
 * (installed and candidate), or from the tool itself.
 *
 * @param {ScanContext} scan - The scan
 * @param {SystemTool} tool - The tool
 * @param {Host} host - Whether this is a container, and its package manager
 * @returns {Promise<UpdateItem | null>} The item, or null for an optional tool
 * that is not there
 */
export const systemItem = async (scan, tool, host) => {
  const { deps } = scan;
  const path = await toolPath(deps, tool);
  /** @type {ItemBase} */
  const base = {
    id: `system:${tool.id}`,
    kind: 'system',
    label: tool.label,
    path,
    applicable: false,
  };

  if (!path) {
    return 'optional' in tool ? null : missingTool(base, tool, host);
  }

  const version = await binaryVersion(deps, path, tool.versionArgs, {
    ...minimalEnv(deps.env),
    LC_ALL: 'C',
  });
  const managed = await packageManaged(deps, path);

  if (host.container || !host.manager || !managed) {
    return tool.id === 'node' && !host.container
      ? unmanagedNode(scan, base, version)
      : untrackedTool(base, version, host.container);
  }

  const found = await queryPackage(
    deps,
    host.manager,
    tool.packages[host.manager]
  );

  if (found) {
    return packagedTool(base, host.manager, found);
  }

  return tool.id === 'node'
    ? unmanagedNode(scan, base, version)
    : untrackedTool(base, version, false);
};
