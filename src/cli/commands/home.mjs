import { randomUUID } from 'node:crypto';
import { cp, lstat, mkdir, readFile, rename, rm } from 'node:fs/promises';
import { dirname, sep } from 'node:path';

import { parseDocument, visit } from 'yaml';

import { loadBootstrapConfig } from '#config/bootstrap.mjs';
import { conflict, invalid } from '#core/errors.mjs';
import { isNotFound, pathExists, writeFileAtomic } from '#core/fs.mjs';
import { socketAnswers } from '#core/net.mjs';
import { createPaths, homeSelection } from '#core/paths.mjs';

import { bind } from '../context.mjs';
import { desktopInstalled, desktopService } from '../desktop.mjs';

/**
 * Also check the pid during startup and shutdown, when the socket can be down.
 * @param {string} home - Current data directory
 * @param {string} socket - Configured endpoint
 */
const requireStopped = async (home, socket) => {
  const running = await socketAnswers(socket);
  if (!running) {
    try {
      const text = await readFile(createPaths(home).pidfile, 'utf8');
      const pid = Number(text);
      if (!Number.isSafeInteger(pid) || pid <= 0) {
        throw invalid('Invalid daemon pidfile');
      }
      process.kill(pid, 0);
    } catch (error) {
      if (
        isNotFound(error) ||
        /** @type {NodeJS.ErrnoException} */ (error).code === 'ESRCH'
      ) {
        return;
      }
      throw error;
    }
  }
  throw conflict('Stop the running Vespiary daemon before migrating');
};

/**
 * Init records absolute file references such as the satellite node token.
 * @param {string} home - Original home
 * @param {string} target - New home
 */
const relocateConfig = async (home, target) => {
  const file = createPaths(target).config;
  const text = await readFile(file, 'utf8');
  const doc = parseDocument(text);
  let changed = false;
  visit(doc, {
    /**
     * Rewrite paths in values while preserving comments and quoting.
     * @param key - Parent slot
     * @param node - YAML value
     */
    Scalar(key, node) {
      if (key === 'key' || typeof node.value !== 'string') {
        return;
      }
      for (const prefix of [home, `file:${home}`]) {
        if (node.value === prefix || node.value.startsWith(prefix + sep)) {
          node.value = node.value.replace(home, () => target);
          changed = true;
          break;
        }
      }
    },
  });
  if (changed) {
    await writeFileAtomic(file, doc.toString(), { mode: 0o600 });
  }
};

/**
 * Leaves the original intact until the copy validates. A failed service
 * refresh restores the original path so the CLI still finds the old home.
 * @param {NodeJS.ProcessEnv} env - CLI environment
 * @param {boolean} apply - Commit the previewed changes
 * @param {{platform?:NodeJS.Platform,installed?:typeof desktopInstalled,install?:typeof desktopService}} [desktop] - Service integration
 */
export const migrateHome = async (env, apply, desktop = {}) => {
  const {
    platform = process.platform,
    installed = desktopInstalled,
    install = desktopService,
  } = desktop;
  const { home, target, legacy } = homeSelection(env, platform);
  if (env.VESPIARY_HOME || env.VESPIARY_CONFIG) {
    throw invalid(
      'Unset VESPIARY_HOME and VESPIARY_CONFIG to migrate the default home'
    );
  }
  if (!legacy) {
    throw invalid('No legacy home to migrate to a different platform default');
  }
  const config = await loadBootstrapConfig({ env });
  const source = await lstat(home);
  if (!source.isDirectory() || config.home !== home) {
    throw invalid('Migration requires a local directory with no home redirect');
  }
  await requireStopped(home, config.socket);
  const exists = await pathExists(target);
  if (exists) {
    throw conflict(`Destination already exists: ${target}`);
  }
  const service = await installed();
  const backup = `${home}.backup-${randomUUID()}`;
  const plan = { home, target, backup, service, apply };
  if (apply) {
    await copyHome(plan, config, env, { platform, install });
  }
  return plan;
};

/**
 * @param {{home:string,target:string,backup:string,service:boolean}} plan - Migration paths
 * @param {import('#config/types.d.ts').BootstrapConfig} config - Current bootstrap
 * @param {NodeJS.ProcessEnv} env - CLI environment
 * @param {{platform:NodeJS.Platform,install:typeof desktopService}} desktop - Service writer
 */
const copyHome = async (
  { home, target, backup, service },
  config,
  env,
  { platform, install }
) => {
  const run = createPaths(home).run;

  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  await mkdir(target, { mode: 0o700 });
  try {
    await cp(home, target, {
      recursive: true,
      verbatimSymlinks: true,
      force: false,
      /**
       * Runtime sockets and stale pids are local to the old process.
       * @param path - Source entry
       */
      filter: path => path !== run,
    });
    if (config.configFileFound) {
      await relocateConfig(home, target);
    }
    await requireStopped(home, config.socket);
    await rename(home, backup);
    try {
      await loadBootstrapConfig({ env, home: target });
      if (service) {
        await install({
          windows: platform === 'win32',
          home: target,
          start: false,
          print: false,
        });
      }
    } catch (error) {
      await rename(backup, home);
      throw error;
    }
  } catch (error) {
    await rm(target, { recursive: true, force: true });
    throw error;
  }
};

/**
 * @param {import('../types.d.ts').Io} io - CLI streams
 * @param {import('commander').Command} program - Root command
 */
export const registerHome = (io, program) => {
  const command = program
    .command('home')
    .description('manage the data directory')
    .command('migrate')
    .description('preview migration to the desktop default')
    .option('--dry-run', 'preview only (default)')
    .option('--apply', 'copy, back up and switch homes')
    .option('--json', 'print JSON');
  bind(io, command, async ({ opts, out }) => {
    if (opts.apply && opts.dryRun) {
      throw invalid('Choose --dry-run or --apply');
    }
    const result = await migrateHome(io.env, Boolean(opts.apply));
    out.result(result, data => {
      out.line(
        `${data.apply ? 'Migrated' : 'Dry run'}: ${data.home} -> ${data.target}`
      );
      out.line(`Backup: ${data.backup}`);
      if (data.service) {
        out.line(
          data.apply
            ? 'Login service updated. Sign in again to start it.'
            : 'Will update the login service.'
        );
      }
      if (!data.apply) {
        out.line('Run vespiary home migrate --apply to proceed.');
      }
    });
  });
};
