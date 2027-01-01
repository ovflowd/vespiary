// Part of the root helper of `vespiary install system-updates`, which the
// install copies beside it: updates the Node.js release folder the install
// found to a newer release of its major line, unpacked beside it, by
// switching the links that name it. Imports nothing but Node.js itself.

import {
  lstat,
  mkdir,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
} from 'node:fs/promises';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  normalize,
  relative,
  resolve,
  sep,
} from 'node:path';

import {
  fetchRelease,
  readKeyring,
  unpackRelease,
} from './system-helper-release.mjs';

/** @import { HelperConfig, HelperDeps, HelperResult } from './system-helper.mjs' */

/** A release folder of nodejs.org's Linux tarballs, and its version. */
export const NODE_DIR =
  /^node-v(\d{1,4}\.\d{1,4}\.\d{1,4})-linux-(x64|arm64|armv7l|ppc64le|s390x)$/;

/** The folder a run downloads and unpacks in, next to the release folders. */
const NODE_STAGING = '.vespiary-node-staging';

/** What a release folder's `lib/node_modules` holds of its own. */
const BUNDLED_MODULES = new Set(['corepack', 'npm']);

/** npm's entry point, below the folder of the global packages. */
const NPM_CLI = 'npm/bin/npm-cli.js';

/**
 * The global npm packages in a release folder's `lib/node_modules` besides
 * its own npm and corepack, which a new release folder would not have.
 *
 * @param {string[]} entries - The folder's entries
 * @returns {string[]} The others
 */
export const globalPackages = entries =>
  entries.filter(
    entry => !entry.startsWith('.') && !BUNDLED_MODULES.has(entry)
  );

/** The most of an error kept in the result. */
const ERROR_CHARS = 2000;

const NODE_VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;

/**
 * The version a request names, when it is an exact `x.y.z`.
 *
 * @param {unknown} value - The request's `node`
 * @returns {string | null} The version, or null
 */
export const checkNodeVersion = value =>
  typeof value === 'string' && NODE_VERSION.test(value) ? value : null;

/**
 * @typedef {object} NodeInstall
 * @property {string} dir - The release folder the binary is in
 * @property {string} parent - The folder of the release folders
 * @property {string} name - The release folder's name
 * @property {string} version - Its version
 * @property {string} arch - Its architecture, as nodejs.org names it
 * @property {{ path: string, target: string }[]} links - The links that
 * name the release folder, which a switch points at the new one
 * @property {string} probe - The binary through the first of those links,
 * which must answer the new version once they are switched
 */

/**
 * Compares two exact Node.js versions.
 *
 * @param {string} a - One version
 * @param {string} b - The other
 * @returns {number} Below 0 when a is older, 0 when the same, above when
 * newer
 */
export const compareNodeVersions = (a, b) => {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);

  for (let index = 0; index < 3; index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);

    if (difference !== 0) {
      return difference;
    }
  }

  return 0;
};

/**
 * Refuses a version that is not newer than the installed one, or of another
 * major line: a new major can break what runs on it.
 *
 * @param {string} installed - The installed version
 * @param {string} wanted - The requested version
 * @returns {void}
 */
export const checkNodeTarget = (installed, wanted) => {
  if (installed.split('.')[0] !== wanted.split('.')[0]) {
    throw new Error(
      `Node.js ${wanted} is not of the installed ${installed.split('.')[0]}.x line`
    );
  }

  if (compareNodeVersions(wanted, installed) <= 0) {
    throw new Error(
      `Node.js ${wanted} is not newer than the installed ${installed}`
    );
  }
};

/**
 * Whether a path is a folder or inside it.
 *
 * @param {string} path - The path
 * @param {string} dir - The folder
 * @returns {boolean} True when it is
 */
const within = (path, dir) => path === dir || path.startsWith(`${dir}${sep}`);

/**
 * A path with its links resolved, or null when it does not resolve.
 *
 * @param {string} path - The path
 * @returns {Promise<string | null>} The resolved path
 */
const realOrNull = async path => {
  try {
    const real = await realpath(path);

    return real;
  } catch {
    return null;
  }
};

/**
 * Refuses a path root must not trust: it and every folder above it, up to
 * `top`, must be the owner's and writable by no one else (a link's own mode
 * means nothing, only its owner). The folders above it must be real ones,
 * not links, so the folders checked are the ones it lives in.
 *
 * @param {string} path - The path; only its last part may be a link
 * @param {Pick<HelperDeps, 'owner' | 'top'>} deps - Who must own it, and
 * where checking stops
 * @returns {Promise<void>}
 */
export const checkRootChain = async (path, deps) => {
  const above = await realOrNull(dirname(path));

  if (above !== dirname(path)) {
    throw new Error(`${path} is reached through a link above it`);
  }

  let current = path;

  for (;;) {
    const info = await lstat(current);
    const writable = !info.isSymbolicLink() && (info.mode & 0o022) !== 0;

    if (info.uid !== deps.owner || writable) {
      throw new Error(`${current} is not root's alone`);
    }

    const parent = dirname(current);

    if (current === deps.top || parent === current) {
      return;
    }

    current = parent;
  }
};

/**
 * The links met resolving a path, one component at a time as the kernel
 * does, each with its target as written. The folder each link is in is a
 * real one, not a link.
 *
 * @param {string} path - An absolute path
 * @returns {Promise<{ path: string, target: string }[]>} The links, in order
 */
export const linkSteps = async path => {
  /** @type {{ path: string, target: string }[]} */
  const steps = [];
  let done = '/';
  let rest = path.split('/').filter(Boolean);

  while (rest.length > 0) {
    const [part = '', ...others] = rest;

    rest = others;

    if (part === '.') {
      continue;
    }

    if (part === '..') {
      done = dirname(done);
      continue;
    }

    const next = join(done, part);
    const info = await lstat(next);

    if (!info.isSymbolicLink()) {
      done = next;
      continue;
    }

    if (steps.length >= 40) {
      throw new Error(`${path} goes through too many links`);
    }

    const target = await readlink(next);

    steps.push({ path: next, target });
    rest = [...target.split('/').filter(Boolean), ...rest];

    if (isAbsolute(target)) {
      done = '/';
    }
  }

  return steps;
};

/**
 * The Node.js binary the install checked, checked again before root runs it,
 * with the npm that came with it: every link on the way, both files and every
 * folder above them must be root's alone.
 *
 * @param {string} path - The binary the install found, links unresolved
 * @param {Pick<HelperDeps, 'owner' | 'top'>} deps - Who must own it, and
 * where checking stops
 * @returns {Promise<{ node: string, npm: string }>} The binary as given, and
 * npm's entry point
 */
export const checkedNode = async (path, deps) => {
  const real = await realOrNull(path);

  if (!real) {
    throw new Error(`${path} leads to no Node.js`);
  }

  const steps = await linkSteps(path);
  const prefix = dirname(dirname(real));
  // Node.js's own releases and packages, then Debian's npm package.
  const bundled = await realOrNull(join(prefix, 'lib/node_modules', NPM_CLI));
  const packaged = await realOrNull(join(prefix, 'share/nodejs', NPM_CLI));
  const npm = bundled ?? packaged;

  if (!npm) {
    throw new Error(`${real} came with no npm`);
  }

  for (const checked of [...steps.map(step => step.path), real, npm]) {
    await checkRootChain(checked, deps);
  }

  return { node: path, npm };
};

/**
 * The links in a folder that name a release folder and lead into it, such
 * as `node`, `npm` and `npx` in `/usr/local/bin`.
 *
 * @param {string} folder - The folder
 * @param {{ name: string, dir: string }} release - The release folder's name
 * and path
 * @returns {Promise<{ path: string, target: string }[]>} The links
 */
const siblingLinks = async (folder, { name, dir }) => {
  const entries = await readdir(folder, { withFileTypes: true });
  /** @type {{ path: string, target: string }[]} */
  const links = [];

  for (const entry of entries) {
    if (!entry.isSymbolicLink()) {
      continue;
    }

    const path = join(folder, entry.name);
    const target = await readlink(path);
    const real = await realOrNull(path);

    if (target.split('/').includes(name) && real && within(real, dir)) {
      links.push({ path, target });
    }
  }

  return links;
};

/**
 * The nodejs.org release folder a Node.js binary is in, and the links to
 * switch for a newer one: the first link on the way that names the folder,
 * either the folder itself (`/opt/node/current`), switched alone, or a file
 * in it (`/usr/local/bin/node`), switched with every link beside it into the
 * same folder. Every link on the way, everything switched and the folder
 * must be root's alone, since root runs what they lead to.
 *
 * @param {string} path - The binary the install found, unresolved
 * @param {Pick<HelperDeps, 'owner' | 'top'>} deps - Who must own it
 * @returns {Promise<NodeInstall>} The install
 */
export const findNodeInstall = async (path, deps) => {
  if (!isAbsolute(path) || normalize(path) !== path) {
    throw new Error(`${path} is not a plain absolute path`);
  }

  const real = await realOrNull(path);
  const dir = real ? dirname(dirname(real)) : '';
  const name = basename(dir);
  const layout = NODE_DIR.exec(name);

  if (!real || !layout || real !== join(dir, 'bin', 'node')) {
    throw new Error(
      `${path} is not the node of a nodejs.org release folder (node-v<version>-linux-<arch>)`
    );
  }

  const steps = await linkSteps(path);
  const first = steps.find(step => step.target.split('/').includes(name));
  const reached = await realOrNull(first?.path ?? '');

  if (!first || !reached || !within(reached, dir)) {
    throw new Error(
      `${path} reaches ${dir} through no link that names it, so there is nothing to switch`
    );
  }

  const siblings = await siblingLinks(dirname(first.path), { name, dir });
  const links = reached === dir ? [first] : siblings;

  for (const link of [...steps, ...links]) {
    await checkRootChain(link.path, deps);
  }

  await checkRootChain(dir, deps);

  return {
    dir,
    parent: dirname(dir),
    name,
    version: /** @type {string} */ (layout[1]),
    arch: /** @type {string} */ (layout[2]),
    links,
    probe: join(first.path, relative(reached, real)),
  };
};

/**
 * Refuses a release folder that holds global npm packages besides its own
 * npm and corepack: a new release folder would not have them.
 *
 * @param {string} dir - The release folder
 * @returns {Promise<void>}
 */
const checkBundledOnly = async dir => {
  /** @type {string[]} */
  let entries;

  try {
    entries = await readdir(join(dir, 'lib', 'node_modules'));
  } catch {
    return;
  }

  const extra = globalPackages(entries);

  if (extra.length > 0) {
    throw new Error(
      `${dir} holds global npm packages (${extra.join(', ')}) a new release folder would not have`
    );
  }
};

/**
 * Whether a path exists, without following a link.
 *
 * @param {string} path - The path
 * @returns {Promise<boolean>} True when it does
 */
const present = async path => {
  try {
    await lstat(path);

    return true;
  } catch {
    return false;
  }
};

/**
 * Refuses a release folder of that name that is already there, whoever
 * unpacked it: something may run from it, and when the links lead
 * elsewhere, someone may have switched back from it.
 *
 * @param {string} final - Where the release folder goes
 * @returns {Promise<void>}
 */
const checkReleaseAbsent = async final => {
  const there = await present(final);

  if (there) {
    throw new Error(
      `${final} is already there: switch to it by hand, or remove it`
    );
  }
};

/**
 * Moves an unpacked release folder next to the installed one. A folder of
 * that name that appeared since the check is refused, never replaced.
 *
 * @param {string} built - The unpacked folder
 * @param {string} final - Where it goes
 * @returns {Promise<void>}
 */
const placeRelease = async (built, final) => {
  await checkReleaseAbsent(final);
  await rename(built, final);
};

/**
 * The new target of each link: the same path with the release folder's
 * name swapped, which must lead into the new folder.
 *
 * @param {NodeInstall} install - The installed release
 * @param {{ name: string, dir: string }} next - The new folder's name and
 * path
 * @returns {Promise<{ path: string, target: string }[]>} The links to write
 */
const switchedLinks = async (install, next) => {
  /** @type {{ path: string, target: string }[]} */
  const links = [];

  for (const link of install.links) {
    const parts = link.target.split('/');

    parts[parts.indexOf(install.name)] = next.name;

    const target = parts.join('/');
    const reached = await realOrNull(resolve(dirname(link.path), target));

    if (!reached || !within(reached, next.dir)) {
      throw new Error(`${next.name} has no ${target} for ${link.path}`);
    }

    links.push({ path: link.path, target });
  }

  return links;
};

/**
 * Points each link at its target: a new link beside it, renamed over it, so
 * the path always resolves to the old target or the new one.
 *
 * @param {{ path: string, target: string }[]} links - The links
 * @returns {Promise<void>}
 */
export const writeLinks = async links => {
  for (const link of links) {
    const next = `${link.path}.vespiary-new`;

    await rm(next, { force: true });
    await symlink(link.target, next);
    await rename(next, link.path);
  }
};

/**
 * Checks the switched links lead to the new binary and that it answers its
 * version.
 *
 * @param {NodeInstall} install - The installed release, with the probe
 * @param {{ binary: string, version: string }} next - The new binary and
 * its version
 * @param {HelperDeps} deps - The system
 * @returns {Promise<void>}
 */
const probeSwitch = async (install, next, deps) => {
  const reached = await realOrNull(install.probe);

  if (reached !== next.binary) {
    throw new Error(
      `${install.probe} leads to ${reached ?? 'nothing'} after the switch, not ${next.binary}`
    );
  }

  const probe = await deps.run([install.probe, '--version'], {
    timeoutMs: 60_000,
  });

  if (probe.code !== 0 || probe.output.trim() !== `v${next.version}`) {
    throw new Error(
      `${install.probe} answers ${probe.output.trim() || `exit ${probe.code}`} after the switch`
    );
  }
};

/**
 * Downloads, checks and unpacks a release next to the installed one, then
 * switches the links to it, and back if a switch fails or the binary they
 * lead to does not answer the new version. Release folders are never
 * removed or replaced: units and scripts written while one was current may
 * run it, so a version whose folder is already there is refused.
 *
 * @param {{ install: NodeInstall, version: string, keyring: Buffer }}
 * input - The installed release, the version and the release keys
 * @param {HelperDeps} deps - The system
 * @returns {Promise<void>}
 */
const replaceNode = async (input, deps) => {
  const { install, version } = input;
  const name = `node-v${version}-linux-${install.arch}`;
  const final = join(install.parent, name);
  const staging = join(install.parent, NODE_STAGING);

  await checkReleaseAbsent(final);
  await rm(staging, { recursive: true, force: true });
  await mkdir(staging, { mode: 0o700 });

  try {
    const tarball = await fetchRelease(
      { version, arch: install.arch, staging, keyring: input.keyring },
      deps
    );
    const built = await unpackRelease(
      { tarball, staging, name, version },
      deps
    );

    await placeRelease(built, final);

    const links = await switchedLinks(install, { name, dir: final });

    try {
      await writeLinks(links);
      await probeSwitch(
        install,
        { binary: join(final, 'bin', 'node'), version },
        deps
      );
    } catch (error) {
      await writeLinks(install.links);

      const message = error instanceof Error ? error.message : String(error);

      throw new Error(`${message}: switched back to ${install.version}`, {
        cause: error,
      });
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
};

/**
 * Updates the Node.js release folder the install found to a newer release
 * of its major line. Anything that fails becomes a failed outcome, with the
 * links as they were.
 *
 * @param {{ id: string, node: string }} request - The request
 * @param {Pick<HelperConfig, 'node' | 'keyring'>} config - The binary the
 * install found and the release keys it copied
 * @param {HelperDeps} deps - The system
 * @returns {Promise<Omit<HelperResult, 'version' | 'startedAt' | 'finishedAt'>>}
 * The outcome
 */
export const updateNode = async (request, config, deps) => {
  const base = { id: request.id, skipped: [] };

  try {
    const install = await findNodeInstall(config.node, deps);

    checkNodeTarget(install.version, request.node);
    await checkBundledOnly(install.dir);

    const keyring = await readKeyring(config.keyring, deps);

    await replaceNode({ install, version: request.node, keyring }, deps);

    return {
      ...base,
      ok: true,
      packages: [{ name: 'node', from: install.version, to: request.node }],
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    return {
      ...base,
      ok: false,
      packages: [],
      error: message.slice(-ERROR_CHARS),
    };
  }
};
