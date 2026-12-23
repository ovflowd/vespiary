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

const execute = promisify(execFile);
export const RELEASE = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9]+(?:\.[a-zA-Z0-9]+)*)?$/;
const PATH = '/usr/local/bin:/usr/bin:/bin';

/**
 * Fetches one bounded asset only from the project's release.
 * @param {string} version - Release
 * @param {string} file - Asset
 * @param {number} limit - Byte limit
 */
const asset = async (version, file, limit) => {
  const response = await fetch(
    `https://github.com/ovflowd/vespiary/releases/download/v${version}/${file}`,
    { signal: AbortSignal.timeout(120000) }
  );
  if (!response.ok || !response.body) {
    throw new Error(`Cannot fetch ${file} (HTTP ${response.status})`);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) {
      throw new Error('Release asset too large');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
};

/**
 * Stages a complete installation before touching the running package.
 * @param {string} dir - Private staging area
 * @param {string} version - Exact target
 */
export const stageRelease = async (dir, version) => {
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
  const path = join(dir, file);
  await writeFile(path, data, { flag: 'wx' });
  await execute(
    '/bin/sh',
    [
      '-c',
      'umask go-w && exec npm "$@"',
      'npm',
      'install',
      '--global',
      '--prefix',
      dir,
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      path,
    ],
    { cwd: dir, env: { PATH, HOME: dir }, timeout: 600000 }
  );
  const root = join(dir, 'lib/node_modules/vespiary');
  const pkg = await readFile(join(root, 'package.json'), 'utf8');
  if (JSON.parse(pkg).version !== version) {
    throw new Error('Wrong staged version');
  }
  return root;
};

/**
 * Waits independently of the daemon so even a failed boot rolls back.
 * @param {string} request - Request path
 * @param {string} id - Attempt
 */
export const awaitHealth = async (request, id) => {
  const until = Date.now() + 300000;
  while (Date.now() < until) {
    await delay(2000);
    const prefix = `${request}.${id}`;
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
 * @param {import('./system-helper.mjs').HelperConfig} config - Root configuration
 * @param {string} cli - Root-owned global entry
 */
const restart = async (config, cli) => {
  const options = { env: { PATH, HOME: '/root' }, cwd: '/', timeout: 120000 };
  const home = dirname(dirname(config.request));
  const unit = await readFile('/etc/systemd/system/vespiary.service', 'utf8');
  const override = /^Environment="VESPIARY_CONFIG=(\/[\w./+-]+)"$/m.exec(
    unit
  )?.[1];
  if (unit.includes('VESPIARY_CONFIG=') && !override) {
    throw new Error('Cannot preserve custom service configuration');
  }
  await execute(
    cli,
    [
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
  await execute('systemctl', ['restart', 'vespiary.service'], options);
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
 * @returns {Promise<string|null>} Why rollback ran, or null on success
 */
export const activatePackage = async (
  { root, staged, previous },
  refresh,
  verify
) => {
  await rename(root, previous);
  try {
    await rename(staged, root);
    await refresh();
    await verify();
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    await rename(previous, root);
    await refresh();
    return String(error);
  }
  return null;
};

/**
 * Keeps the old dependency tree intact until the new daemon passes checks.
 * @param {{id:string,vespiary:string}} request - Validated request
 * @param {import('./system-helper.mjs').HelperConfig} config - Root configuration
 */
export const replacePackage = async ({ id, vespiary }, config) => {
  const local = await lstat('/usr/local/bin/vespiary').catch(() => null);
  const prefix = local ? '/usr/local' : '/usr';
  const root = join(prefix, 'lib/node_modules/vespiary');
  const cli = join(prefix, 'bin/vespiary');
  const result = { id, packages: [], skipped: [] };
  let dir;
  try {
    await checkInstalled(root, cli, vespiary);
    dir = await mkdtemp(join(dirname(root), '.update-'));
    const previous = join(dir, 'previous');
    const staged = await stageRelease(dir, vespiary);
    const failure = await activatePackage(
      { root, staged, previous },
      () => restart(config, cli),
      () => awaitHealth(config.request, id)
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
    return { ...result, ok: false, error: String(error).slice(0, 500) };
  } finally {
    if (dir) {
      const backup = await lstat(join(dir, 'previous')).catch(() => null);
      if (!backup) {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }
};
