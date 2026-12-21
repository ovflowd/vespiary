import { readFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';

import { invalid, isVespiaryError, VespiaryError } from '#core/errors.mjs';
import { isNotFound, writeFileAtomic } from '#core/fs.mjs';
import { defaultNodeName } from '#core/node-name.mjs';
import { resolveHome } from '#core/paths.mjs';
import { adminEndpoint } from '#core/windows-pipe.mjs';

import { bootstrapFileSchema } from './bootstrap-schema.mjs';
import {
  CONFIG_FILE_NAME,
  MASTER_KEY_FILE_NAME,
  SQLITE_FILE_NAME,
} from './constants.mjs';
import { applyEnvOverrides } from './env.mjs';
import { mergePatch } from './utils.mjs';
import { resolveValueRef } from './value-ref.mjs';

/**
 * @import {
 *   BootstrapConfig,
 *   BootstrapFile,
 *   BootstrapFileInput,
 *   LoadBootstrapOptions,
 * } from './types.d.ts'
 */

/**
 * Reads and parses the config file; a missing file reads as empty.
 *
 * @param {string} path - The config file
 * @returns {Promise<{ raw: Record<string, unknown>, found: boolean }>} The
 * parsed mapping, and whether the file exists
 */
const readConfigFile = async path => {
  try {
    const text = await readFile(path, 'utf8');
    const parsed = parseYaml(text) ?? {};

    if (typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw invalid(`${path}: top level must be a mapping`);
    }

    return { raw: parsed, found: true };
  } catch (error) {
    if (isNotFound(error)) {
      return { raw: {}, found: false };
    }

    if (isVespiaryError(error)) {
      throw error;
    }

    throw new VespiaryError(
      'E_INVALID',
      `cannot read ${path}: ${/** @type {Error} */ (error).message}`,
      { cause: error }
    );
  }
};

/**
 * Validates a bootstrap config against the file schema, filling defaults.
 *
 * @param {unknown} config - The config to validate
 * @param {string} what - How the error names it
 * @returns {BootstrapFile} The validated config
 */
const parseBootstrapFile = (config, what) => {
  const result = bootstrapFileSchema.safeParse(config);

  if (!result.success) {
    throw invalid(
      `invalid ${what}: ${z.prettifyError(result.error)}`,
      result.error.issues
    );
  }

  return result.data;
};

/**
 * Resolves a nullable `env:`/`file:` value reference.
 *
 * @param {string | null} value - The configured value
 * @param {NodeJS.ProcessEnv} env - The environment `env:` reads
 * @returns {Promise<string | null>} The resolved value, or null
 */
const resolveNullableRef = async (value, env) =>
  value === null ? null : resolveValueRef(value, env);

/**
 * Picks the store driver (postgres for a postgres URL, else SQLite); a SQLite
 * path is relative to the home.
 *
 * @param {BootstrapFile['store']['driver']} configured - The driver set in
 * the config, if any
 * @param {string | null} url - The resolved store URL
 * @param {(path: string) => string} inHome - Resolves a path in the home
 * @returns {BootstrapConfig['store']} The driver and its URL
 */
const resolveStore = (configured, url, inHome) => {
  const driver =
    configured ??
    (url && /^postgres(ql)?:\/\//.test(url) ? 'postgres' : 'sqlite');

  if (driver === 'sqlite') {
    return { driver, url: inHome(url ?? SQLITE_FILE_NAME) };
  }

  if (!url) {
    throw invalid('store.driver postgres needs store.url (postgres://...)');
  }

  return { driver, url };
};

/**
 * Rejects cluster modes the rest of the config cannot support.
 *
 * @param {BootstrapFile['cluster']} cluster - The validated cluster section
 * @param {string} driver - The store driver
 * @returns {void}
 */
const assertClusterFits = (cluster, driver) => {
  if (cluster.mode === 'member' && driver !== 'postgres') {
    throw invalid('cluster.mode member needs a shared postgres store');
  }

  if (
    cluster.mode === 'satellite' &&
    (!cluster.primaryUrl || !cluster.nodeToken)
  ) {
    throw invalid(
      'cluster.mode satellite needs cluster.primaryUrl and cluster.nodeToken'
    );
  }
};

/**
 * Where the master key comes from: the configured file (relative to the
 * home) or variable, else `master.key` in the home.
 *
 * @param {BootstrapFile['masterKey']} masterKey - The validated setting
 * @param {{ home: string, inHome: (path: string) => string }} location - The
 * resolved home, and its path resolver
 * @returns {BootstrapConfig['masterKey']} The key source
 */
const resolveMasterKey = (masterKey, { home, inHome }) => {
  if (!masterKey) {
    return { file: join(home, MASTER_KEY_FILE_NAME) };
  }

  return 'file' in masterKey ? { file: inHome(masterKey.file) } : masterKey;
};

/**
 * Loads `config.yaml` (from `options.configFile`, `VESPIARY_CONFIG`, or
 * `$VESPIARY_HOME/config.yaml`), applies `VESPIARY_*` overrides, validates,
 * and fills defaults. A missing file is fine: everything has a default.
 *
 * @param {LoadBootstrapOptions} [options] - The environment, and explicit
 * config file or home
 * @returns {Promise<BootstrapConfig>} The resolved bootstrap config
 */
export const loadBootstrapConfig = async (options = {}) => {
  const env = options.env ?? process.env;
  const initialHome = options.home ? resolve(options.home) : resolveHome(env);
  const configFile = resolve(
    options.configFile ??
      env.VESPIARY_CONFIG ??
      join(initialHome, CONFIG_FILE_NAME)
  );
  const { raw, found } = await readConfigFile(configFile);
  if (options.store) {
    raw.store = mergePatch(raw.store ?? {}, options.store);
  }
  const withEnv = applyEnvOverrides(raw, env);

  if (options.home) {
    withEnv.home = options.home;
  }

  const file = parseBootstrapFile(withEnv, `bootstrap config (${configFile})`);
  const home = resolve(file.home ?? initialHome);

  /**
   * Resolves a configured path against the home.
   *
   * @param {string} path - A path, relative to the home unless absolute
   * @returns {string} The absolute path
   */
  const inHome = path => (isAbsolute(path) ? path : resolve(home, path));
  const storeUrl = await resolveNullableRef(file.store.url, env);
  const nodeToken = await resolveNullableRef(file.cluster.nodeToken, env);
  const store = resolveStore(file.store.driver, storeUrl, inHome);

  assertClusterFits(file.cluster, store.driver);

  return {
    home,
    configFile,
    configFileFound: found,
    listen: file.listen,
    socket: adminEndpoint(inHome(file.socket ?? join('run', 'vespiary.sock'))),
    logLevel: file.logLevel,
    store,
    cluster: {
      ...file.cluster,
      nodeName: file.cluster.nodeName ?? defaultNodeName(options.hostname?.()),
      nameFromHost: file.cluster.nodeName === undefined,
      nodeToken,
    },
    executor: file.executor,
    files: file.files,
    masterKey: resolveMasterKey(file.masterKey, { home, inHome }),
    seed: file.seed,
  };
};

/**
 * Writes a bootstrap config file (0600, atomic).
 *
 * @param {string} path - Where to write it
 * @param {BootstrapFileInput} config - The file's content, as the file
 * schema accepts it
 * @returns {Promise<void>}
 */
export const writeBootstrapConfig = async (path, config) => {
  parseBootstrapFile(config, 'bootstrap config');

  await writeFileAtomic(path, stringifyYaml(config), { mode: 0o600 });
};
