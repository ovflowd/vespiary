import { basename, dirname, isAbsolute, join, sep } from 'node:path';

import { minimalEnv } from '#core/process.mjs';
import { shellJoin } from '#core/shell.mjs';

import { QUERY_TIMEOUT_MS } from './constants.mjs';
import { cachedLatest, nodeLatest } from './latest.mjs';
import { globalPackages, NODE_DIR } from './system-helper-node.mjs';
import { NODE_DIST } from './system-helper-release.mjs';
import {
  helperNodeLink,
  helperState,
  installCommand,
} from './system-updates.mjs';
import { restartCommand } from './system.mjs';
import { extractVersion, stateOf } from './versions.mjs';

/**
 * @import {
 *   InstallKind,
 *   PackageManager,
 *   ScanContext,
 *   UpdateItem,
 *   UpdatesDeps,
 * } from './types.d.ts'
 */

/**
 * @typedef {object} NodeHow
 * @property {InstallKind} install - How it was installed
 * @property {boolean} applicable - Whether the root helper may update it
 * @property {string | null} command - What to run by hand
 * @property {string | null} note - Why, when it is not obvious
 * @property {string | null} [disk] - The version a restart would run, when
 * it is not the running binary's
 */

/** Version managers, by a folder in the paths of the Node.js they install. */
const VERSION_MANAGERS = Object.freeze([
  ['nvm', `${sep}.nvm${sep}`],
  ['fnm', `${sep}fnm${sep}`],
  ['Volta', `${sep}.volta${sep}`],
  ['asdf', `${sep}.asdf${sep}`],
  ['mise', `${sep}mise${sep}`],
]);

/** nodejs.org's name for each architecture Node.js reports. */
const DIST_ARCH = Object.freeze({
  x64: 'x64',
  arm64: 'arm64',
  arm: 'armv7l',
  ppc64: 'ppc64le',
  s390x: 's390x',
});

/**
 * The version a Node.js binary answers.
 *
 * @param {UpdatesDeps} deps - The system
 * @param {string} path - The binary
 * @returns {Promise<string | null>} The version, or null
 */
const versionAt = async (deps, path) => {
  const result = await deps.run(path, ['--version'], {
    env: { ...minimalEnv(deps.env), LC_ALL: 'C' },
    timeoutMs: QUERY_TIMEOUT_MS,
  });

  return result.code === 0 ? extractVersion(result.stdout) : null;
};

/**
 * Where a path really lives, or null when it does not resolve.
 *
 * @param {UpdatesDeps} deps - The system
 * @param {string} path - The path
 * @returns {Promise<string | null>} The resolved path
 */
const realOrNull = async (deps, path) => {
  try {
    const real = await deps.realpath(path);

    return real;
  } catch {
    return null;
  }
};

/**
 * The release folder of a binary from a nodejs.org tarball, such as
 * `/opt/node-v26.14.0-linux-x64` for its `bin/node`, or null.
 *
 * @param {string} real - The binary, links resolved
 * @returns {string | null} The folder
 */
export const releaseFolderOf = real => {
  const dir = dirname(dirname(real));

  return basename(dirname(real)) === 'bin' &&
    basename(real) === 'node' &&
    NODE_DIR.test(basename(dir))
    ? dir
    : null;
};

/**
 * The commands that update a nodejs.org tarball unpacked straight into a
 * prefix, the way it was installed: download the release and its
 * checksums, check one against the other, unpack over the prefix as root,
 * then restart.
 *
 * @param {ScanContext} scan - The scan
 * @param {{ prefix: string, version: string | null }} target - The prefix and
 * the release
 * @returns {string | null} The command, or null without a release
 */
const flatCommand = (scan, { prefix, version }) => {
  const arch = DIST_ARCH[/** @type {keyof typeof DIST_ARCH} */ (process.arch)];

  if (!version || !arch) {
    return null;
  }

  const tarball = `node-v${version}-linux-${arch}.tar.xz`;
  const base = `${NODE_DIST}/v${version}`;

  return [
    'cd "$(mktemp -d)"',
    shellJoin(['curl', '-fsSLO', `${base}/${tarball}`]),
    shellJoin(['curl', '-fsSLO', `${base}/SHASUMS256.txt`]),
    'sha256sum --check --ignore-missing SHASUMS256.txt',
    shellJoin([
      'sudo',
      'tar',
      '-xJf',
      tarball,
      '-C',
      prefix,
      '--strip-components=1',
      '--no-same-owner',
    ]),
    restartCommand(scan.home),
  ].join(' && ');
};

/**
 * The global npm packages in a release folder besides its own, which the
 * root helper refuses to leave behind.
 *
 * @param {UpdatesDeps} deps - The system
 * @param {string} dir - The release folder
 * @returns {Promise<string[]>} The packages
 */
const releasePackages = async (deps, dir) => {
  try {
    const entries = await deps.listDir(join(dir, 'lib', 'node_modules'));

    return globalPackages(entries);
  } catch {
    return [];
  }
};

/**
 * Why the root helper cannot update the release folder a link leads to, or
 * null when it can: the host is not apt, the folder holds global npm
 * packages, or the helper is missing or switches another binary.
 *
 * @param {ScanContext} scan - The scan
 * @param {{ manager: PackageManager | null, real: string }} release - The
 * host's package manager and the binary the link leads to
 * @returns {Promise<Pick<NodeHow, 'command' | 'note'> | null>} Why not
 */
const helperRefusal = async (scan, { manager, real }) => {
  const { deps } = scan;
  const folder = dirname(dirname(real));

  if (manager !== 'apt') {
    return {
      command: null,
      note: 'from nodejs.org: Vespiary updates it on Debian and Ubuntu only',
    };
  }

  const packages = await releasePackages(deps, folder);

  if (packages.length > 0) {
    return {
      command: null,
      note: `${folder} holds global npm packages (${packages.join(', ')}) a new release folder would not have: update it by hand`,
    };
  }

  const helper = await helperState(deps, scan.home);
  const install = installCommand(deps.user, scan.home);

  if (helper !== 'installed') {
    return {
      command: install,
      note: 'from nodejs.org: Vespiary updates it once root installs its helper',
    };
  }

  const switches = await helperNodeLink(deps);
  const reached = await realOrNull(deps, switches ?? '');

  if (!switches || switches === reached || reached !== real) {
    return {
      command: install,
      note: `the system update helper switches ${switches ?? 'no binary'}, not a link to ${folder}: install it again from a shell whose node is that link`,
    };
  }

  return null;
};

/**
 * How a release folder behind a link can be updated: by the root helper
 * once root installed it on an apt host, else not by Vespiary. A restart
 * runs what started the daemon, an absolute path or else `node` on PATH, so
 * only a link there reaches a newer folder.
 *
 * @param {ScanContext} scan - The scan
 * @param {{ dir: string, manager: PackageManager | null }} release - The
 * release folder and the host's package manager
 * @returns {Promise<NodeHow>} How
 */
const releaseInstall = async (scan, { dir, manager }) => {
  const { deps } = scan;
  const onPath = await deps.which('node', deps.env);
  const started = isAbsolute(deps.argv0) ? deps.argv0 : onPath;
  const real = await realOrNull(deps, started ?? '');

  if (started !== null && started === real && releaseFolderOf(real)) {
    return {
      install: 'tarball',
      applicable: false,
      command: null,
      note: `the daemon starts ${started} itself, so a restart would keep that release: start it through a link to it, such as /usr/local/bin/node (\`vespiary install service\` writes the one on PATH)`,
    };
  }

  const linked =
    started !== null &&
    real !== null &&
    dirname(releaseFolderOf(real) ?? '') === dirname(dir);

  if (!linked) {
    return {
      install: 'tarball',
      applicable: false,
      command: null,
      note: `from nodejs.org, but no link on PATH leads to ${dir}: update it by hand`,
    };
  }

  // Once the links lead to a newer folder, a restart runs that one.
  const switched = real !== join(dir, 'bin', 'node');
  const disk = await versionAt(deps, started);
  const base = {
    install: /** @type {const} */ ('tarball'),
    disk: switched ? disk : null,
  };
  const refusal = await helperRefusal(scan, { manager, real });

  return refusal
    ? { ...base, applicable: false, ...refusal }
    : { ...base, applicable: true, command: null, note: null };
};

/**
 * How a Node.js from outside a package manager was installed and can be
 * updated: a nodejs.org release folder behind a link, by the root helper; a
 * tarball unpacked straight into a prefix, by hand; one from a version
 * manager, with that manager.
 *
 * @param {ScanContext} scan - The scan
 * @param {{ real: string, latest: string | null, manager: PackageManager | null }}
 * node - The running binary, links resolved, the latest release of its line
 * and the host's package manager
 * @returns {Promise<NodeHow>} How
 */
export const nodeInstall = async (scan, { real, latest, manager }) => {
  const managed = VERSION_MANAGERS.find(([, folder]) => real.includes(folder));

  if (managed) {
    return {
      install: 'other',
      applicable: false,
      command: null,
      note: `installed with ${managed[0]}: update it with ${managed[0]}`,
    };
  }

  const dir = releaseFolderOf(real);

  if (dir) {
    return releaseInstall(scan, { dir, manager });
  }

  const prefix = dirname(dirname(real));
  const headers = await scan.deps.exists(
    join(prefix, 'include', 'node', 'node_version.h')
  );

  if (headers && basename(dirname(real)) === 'bin') {
    return {
      install: 'tarball',
      applicable: false,
      command: flatCommand(scan, { prefix, version: latest }),
      note: `unpacked straight into ${prefix}: Vespiary only switches a release folder behind a link`,
    };
  }

  return {
    install: 'other',
    applicable: false,
    command: null,
    note: 'not from a package manager: update it the way you installed it',
  };
};

/**
 * Node.js from outside a package manager: the newest release of its major
 * line from nodejs.org, how it can be updated, and a restart pending when
 * the binary a restart would run is newer than the running one.
 *
 * @param {ScanContext} scan - The scan
 * @param {Pick<UpdateItem, 'id' | 'kind' | 'label' | 'path' | 'applicable'>}
 * base - The item's identity
 * @param {{ version: string | null, manager: PackageManager | null }} node
 * - The running binary's version and the host's package manager
 * @returns {Promise<UpdateItem>} The item
 */
export const unmanagedNode = async (scan, base, { version, manager }) => {
  const { deps } = scan;
  const major = Number(version?.split('.')[0] ?? 0);
  const latest = await cachedLatest(
    scan.latest,
    { key: `node:${major}`, now: scan.now, force: scan.force },
    () => nodeLatest(deps, major)
  );
  const real = await realOrNull(deps, deps.execPath);
  const how = await nodeInstall(scan, {
    real: real ?? deps.execPath,
    latest: latest.version,
    manager,
  });
  const { disk, ...rest } = how;
  const item = {
    ...base,
    ...rest,
    installed: version,
    latest: latest.version,
    source: `nodejs.org v${major}`,
    state: stateOf(disk ?? version, latest.version),
    note: how.note ?? (latest.error ? `latest unknown: ${latest.error}` : null),
  };

  return withRestart(scan, item, disk ?? version);
};

/**
 * A Node.js item with a restart pending when the binary a restart would run
 * answers another version than the running one, as after the root helper
 * or apt replaced it.
 *
 * @param {ScanContext} scan - The scan
 * @param {UpdateItem} item - The item
 * @param {string | null} disk - The version a restart would run
 * @returns {UpdateItem} The item
 */
export const withRestart = (scan, item, disk) => {
  const running = scan.deps.runningNode;

  if (!running || !disk || running === disk) {
    return item;
  }

  return {
    ...item,
    installed: running,
    restartPending: true,
    command:
      item.state === 'current' || item.applicable
        ? restartCommand(scan.home)
        : item.command,
    note: `${disk} is installed: restart the daemon to run it`,
  };
};
