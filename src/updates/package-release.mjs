import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  lstat,
  writeFile,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  realpath,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

import {
  attestationsUrl,
  download,
  verifyProvenance,
} from './release-provenance.mjs';
import { checkedNode, compareNodeVersions } from './system-helper-node.mjs';

/** @import { HelperConfig } from './system-helper.mjs' */
/** @import { SigstoreKeys } from './types.d.ts' */

const execute = promisify(execFile);
export const RELEASE = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9]+(?:\.[a-zA-Z0-9]+)*)?$/;
const PATH = '/usr/local/bin:/usr/bin:/bin';
const SYSTEM_PATH = '/usr/sbin:/usr/bin:/sbin:/bin';
const UNIT_DIR = '/etc/systemd/system';

/** Every unit `vespiary install service --systemd-system` can write. */
export const SERVICE_UNITS = Object.freeze([
  'vespiary.service',
  'vespiary.socket',
  'vespiary-agent@.service',
  'vespiary-agent.socket',
  'vespiary-agents.slice',
  'vespiary.slice',
  'vespiary-memory@.service',
  'vespiary-memory.socket',
  'vespiary-review@.service',
  'vespiary-review.socket',
]);

/**
 * Fetches one bounded asset only from the project's release.
 * @param {string} version - Release
 * @param {string} file - Asset
 * @param {number} limit - Byte limit
 * @returns {Promise<Buffer<ArrayBuffer>>} The asset
 */
const asset = (version, file, limit) =>
  download(
    `https://github.com/ovflowd/vespiary/releases/download/v${version}/${file}`,
    file,
    limit
  );

/**
 * Refuses a tarball without proof that release.yml built it for its tag.
 * @param {{ version: string, digest: string }} release - The release and the
 * tarball's hex SHA-256
 * @param {Readonly<SigstoreKeys>} [trust] - Sigstore's keys; tests pass their
 * own
 */
const checkProvenance = async (release, trust) => {
  const listed = await download(
    attestationsUrl(release.digest),
    'the build provenance from api.github.com'
  );
  await verifyProvenance(release, JSON.parse(listed.toString()), trust);
};

/**
 * Stages a complete installation before touching the running package. Nothing
 * of it is installed without proof that release.yml built it for its tag.
 * @param {string} dir - Private staging area
 * @param {string} version - Exact target
 * @param {{npm:string[],path:string,trust?:SigstoreKeys}} [tools] - npm, the
 * PATH it runs with, and for tests their own signing keys
 * @returns {Promise<string>} The path of the staged package tree.
 */
export const stageRelease = async (
  dir,
  version,
  tools = { npm: ['npm'], path: PATH }
) => {
  if (!RELEASE.test(version)) {
    throw new Error('Invalid release');
  }
  const file = `vespiary-${version}.tgz`;
  const sums = await asset(version, 'SHA256SUMS', 65536);
  const data = await asset(version, file, 128 * 1024 * 1024);
  const hash = createHash('sha256').update(data).digest('hex');
  if (!sums.toString().split(/\r?\n/).includes(`${hash}  ${file}`)) {
    throw new Error('Release checksum mismatch');
  }
  await checkProvenance({ version, digest: hash }, tools.trust);
  const path = join(dir, file);
  await writeFile(path, data, { flag: 'wx' });
  await execute(
    '/bin/sh',
    [
      '-c',
      'umask go-w && exec "$@"',
      'npm',
      ...tools.npm,
      'install',
      '--global',
      '--prefix',
      dir,
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      path,
    ],
    {
      cwd: dir,
      env: { PATH: tools.path, HOME: dir, NODE_DISABLE_COMPILE_CACHE: '1' },
      timeout: 600000,
    }
  );
  const root = join(dir, 'lib/node_modules/vespiary');
  const text = await readFile(join(root, 'package.json'), 'utf8');
  const pkg = JSON.parse(text);
  if (pkg.version !== version) {
    throw new Error('Wrong staged version');
  }
  // The updater installs the service with its own Node.js, and the container
  // starts the daemon with it.
  const needed = /^>=(\d+\.\d+\.\d+)$/.exec(pkg.engines?.node)?.[1];
  const node = process.versions.node;
  if (needed && compareNodeVersions(node, needed) < 0) {
    throw new Error(
      `Vespiary ${version} needs Node.js ${needed} or later, and the updater runs on ${node}. Nothing was changed. With Docker, pull a newer image. Elsewhere, install a newer Node.js, repeat \`vespiary install service\` and \`sudo vespiary install system-updates\` with their options, and update again`
    );
  }
  return root;
};

/**
 * Waits independently of the daemon so even a failed boot rolls back.
 * @param {string} request - Request path
 * @param {string} id - Attempt
 */
export const awaitHealth = async (request, id) => {
  const prefix = `${request}.${id}`;
  const until = Date.now() + 300000;
  while (Date.now() < until) {
    await delay(2000);
    const failed = await lstat(`${prefix}.failed`).catch(() => null);
    if (failed?.isFile()) {
      throw new Error('Doctor or smoke lease failed');
    }
    const ok = await lstat(`${prefix}.ok`).catch(() => null);
    if (ok?.isFile()) {
      return;
    }
  }
  throw new Error('No healthy daemon reconnected within five minutes');
};

/**
 * Regenerates daemon and agent units with the release's service installer.
 * @param {HelperConfig} config - Root configuration
 * @param {string} cli - Root-owned entry point of the package
 * @param {{node:string,path:string,run?:typeof execute,unitDir?:string}} tools - The Node.js the install checked, root's PATH and stand-ins for tests
 */
export const refreshService = async (
  config,
  cli,
  { node, path, run = execute, unitDir = UNIT_DIR }
) => {
  const options = {
    env: { PATH: path, HOME: '/root' },
    cwd: '/',
    timeout: 120000,
  };
  const home = dirname(dirname(config.request));
  const unit = await readFile(join(unitDir, 'vespiary.service'), 'utf8');
  const override = /^Environment="VESPIARY_CONFIG=(\/[\w./+-]+)"$/m.exec(
    unit
  )?.[1];
  if (unit.includes('VESPIARY_CONFIG=') && !override) {
    throw new Error('Cannot preserve custom service configuration');
  }
  await run(
    node,
    [
      cli,
      'install',
      'service',
      '--systemd-system',
      '--user',
      config.user,
      '--home',
      home,
      ...(override ? ['--config', override] : []),
      '--no-start',
    ],
    options
  );
  await run('systemctl', ['restart', 'vespiary.service'], options);
};

/**
 * @param {string} path - Unit file
 * @returns {Promise<string|null>} Unit contents, or null on any read error
 */
const unitText = async path => {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
};

/**
 * Keeps the units as they are, so a rollback puts them back itself and never
 * runs the installer of the older release as root.
 * @param {{path:string,run?:typeof execute,unitDir?:string}} tools - Root's PATH and stand-ins for tests
 * @returns {Promise<()=>Promise<void>>} Writes them back and restarts the daemon
 */
export const saveService = async ({
  path,
  run = execute,
  unitDir = UNIT_DIR,
}) => {
  /** @type {Map<string,string|null>} */
  const units = new Map();
  for (const name of SERVICE_UNITS) {
    const text = await unitText(join(unitDir, name));
    units.set(name, text);
  }
  return async () => {
    for (const [name, text] of units) {
      const file = join(unitDir, name);
      const current = await unitText(file);
      if (current === text) {
        continue;
      }
      await rm(file, { force: true });
      if (text !== null) {
        await writeFile(file, text, { flag: 'wx', mode: 0o644 });
      }
    }
    const options = { env: { PATH: path }, cwd: '/', timeout: 120000 };
    await run('systemctl', ['daemon-reload'], options);
    await run('systemctl', ['restart', 'vespiary.service'], options);
  };
};

/**
 * Refuses a user-managed package or a downgrade through the root channel.
 * @param {string} root - Global install
 * @param {string} entry - Installed binary
 * @param {string} version - Requested release
 */
const checkInstalled = async (root, entry, version) => {
  for (let dir = root; dir !== '/'; dir = dirname(dir)) {
    const info = await stat(dir);
    const real = await realpath(dir);
    if (info.uid !== 0 || info.mode & 0o022 || real !== dir) {
      throw new Error('Expected root-owned global installation');
    }
  }
  const cli = await realpath(entry);
  if (cli !== join(root, 'bin/vespiary.mjs')) {
    throw new Error('Unexpected global CLI path');
  }
  const pkg = await readFile(join(root, 'package.json'), 'utf8');
  const current = String(JSON.parse(pkg).version);
  const [base, pre] = current.split('-');
  const [next, tag] = version.split('-');
  const order = String(next).localeCompare(String(base), 'en', {
    numeric: true,
  });
  if (
    order < 0 ||
    (!order &&
      (!pre || (tag && tag.localeCompare(pre, 'en', { numeric: true }) <= 0)))
  ) {
    throw new Error('Expected a newer release');
  }
};

/**
 * Switches complete package trees. Preserve the backup if restoration fails.
 * @param {{root:string,staged:string,previous:string}} paths - Same filesystem
 * @param {()=>Promise<void>} refresh - Install units and restart
 * @param {()=>Promise<void>} verify - Watchdog
 * @param {()=>Promise<void>} [restore] - Put the previous units back and restart
 * @returns {Promise<string|null>} Why rollback ran, or null on success
 */
export const activatePackage = async (
  { root, staged, previous },
  refresh,
  verify,
  restore = refresh
) => {
  await rename(root, previous);
  try {
    await rename(staged, root);
    await refresh();
    await verify();
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    await rename(previous, root);
    await restore();
    return String(error);
  }
  return null;
};

/**
 * Keeps the old dependency tree intact until the new daemon passes checks. What
 * fails before the switch leaves the old release running, as a rollback does.
 * @param {{id:string,vespiary:string}} request - Validated request
 * @param {HelperConfig} config - Root configuration
 * @param {string} [given] - Where npm put it; a stand-in for tests
 * @returns {Promise<{id: string, packages: never[], skipped: never[], ok:
 * boolean, error?: string, rolledBack?: boolean}>}
 * The package replacement outcome and any rollback details.
 */
export const replacePackage = async ({ id, vespiary }, config, given) => {
  const local = await lstat('/usr/local/bin/vespiary').catch(() => null);
  const prefix = given ?? (local ? '/usr/local' : '/usr');
  const root = join(prefix, 'lib/node_modules/vespiary');
  const cli = join(prefix, 'bin/vespiary');
  const result = { id, packages: [], skipped: [] };
  let dir;
  let switching = false;
  try {
    await checkInstalled(root, cli, vespiary);
    const { node, npm } = await checkedNode(config.node, {
      owner: 0,
      top: '/',
    });
    const tools = { node, path: `${SYSTEM_PATH}:${dirname(node)}` };
    dir = await mkdtemp(join(dirname(root), '.update-'));
    const previous = join(dir, 'previous');
    const staged = await stageRelease(dir, vespiary, {
      npm: [node, npm],
      path: tools.path,
    });
    const restore = await saveService(tools);
    switching = true;
    const failure = await activatePackage(
      { root, staged, previous },
      () => refreshService(config, join(root, 'bin/vespiary.mjs'), tools),
      () => awaitHealth(config.request, id),
      restore
    );
    if (failure) {
      return {
        ...result,
        ok: false,
        error: `Rolled back: ${failure}`.slice(0, 500),
        rolledBack: true,
      };
    }
    await rm(previous, { recursive: true, force: true });
    return { ...result, ok: true };
  } catch (error) {
    return {
      ...result,
      ok: false,
      error: String(error).slice(0, 500),
      rolledBack: !switching,
    };
  } finally {
    if (dir) {
      const backup = await lstat(join(dir, 'previous')).catch(() => null);
      if (!backup) {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }
};
