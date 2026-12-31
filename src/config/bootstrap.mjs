import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';

import { writeFileAtomic } from '#core/atomic-write.mjs';
import { invalid, isVespiaryError, VespiaryError } from '#core/errors.mjs';
import { isNotFound, openNoFollow } from '#core/file-entry.mjs';
import { lstatOrNull } from '#core/fs.mjs';
import { defaultNodeName } from '#core/node-name.mjs';
import { othersOnTheWay } from '#core/owners.mjs';
import { resolveHome } from '#core/paths.mjs';
import { adminEndpoint } from '#core/windows-pipe.mjs';

import { bootstrapFileSchema } from './bootstrap-schema.mjs';
import {
  CONFIG_FILE_NAME,
  MASTER_KEY_FILE_NAME,
  MAX_CONFIG_BYTES,
  SQLITE_FILE_NAME,
} from './constants.mjs';
import { applyEnvOverrides } from './env.mjs';
import { mergePatch } from './merge-patch.mjs';
import { resolveValueRef } from './value-ref.mjs';

/**
 * @import {
 *   BootstrapConfig,
 *   BootstrapFile,
 *   BootstrapFileInput,
 *   LoadBootstrapOptions,
 *   PlainConfig,
 *   PlainConfigOptions,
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
 * The start of a postgres URL without its `://`, or a login where a path has
 * none: `user:password@` before any single slash, unless it begins with a
 * drive (`C:\`). Such a path can still be written with `./` before it. Also
 * the options of psql (`host=... password=...`), but not those of a socket.
 */
const POSTGRES_SLIP =
  /^["'\s]*postgres(?:ql)?(?::|\/\/|\/[^/]*:.*@)|^(?!socket:).*\bpassword\s*=|^(?![a-z]:[\\/])(?:[^/]*\/\/.*|[^/]*):.*@/i;

/** A socket address with a password, which only the postgres driver reads. */
const SOCKET_WITH_PASSWORD = /^\s*socket:.*\bpassword\s*=/i;

/** What the driver takes for a URL. From any other it makes a database name. */
const DRIVER_URL = /^\s*(?:postgres(?:ql)?|socket):\/\//i;

/** A login after `postgres:///`, which the driver takes for the database. */
const LOGIN_IN_PATH = /^[^?]*:\/\/\/[^?]*:.*@/;

/**
 * Whether a store URL is a mistyped postgres one. As a path it would become
 * folders, one of them named after a password, and as a postgres URL it would
 * put the password into the error.
 *
 * @param {string} url - The resolved store URL
 * @param {string} driver - The store driver
 * @returns {boolean} True when it must not be used
 */
const isMistyped = (url, driver) =>
  url.includes('://')
    ? driver === 'sqlite' || !DRIVER_URL.test(url) || LOGIN_IN_PATH.test(url)
    : POSTGRES_SLIP.test(url) ||
      (driver !== 'postgres' && SOCKET_WITH_PASSWORD.test(url));

/**
 * Picks the store driver (postgres for a postgres URL, else SQLite); a SQLite
 * path is relative to the home.
 *
 * @param {BootstrapFile['store']['driver']} configured - The driver set in
 * the config, if any
 * @param {string | null} url - The resolved store URL
 * @param {(path: string) => string} inHome - Resolves a path in the home
 * @param {Pick<BootstrapFile['store'], 'synchronous' | 'cache'>} settings
 * - SQLite's `synchronous` level, and whether reads are kept
 * @returns {BootstrapConfig['store']} The driver, its URL, whether it keeps
 * reads and, for SQLite, its `synchronous` level
 */
const resolveStore = (configured, url, inHome, { synchronous, cache }) => {
  const driver =
    configured ??
    (url && /^postgres(ql)?:\/\//.test(url) ? 'postgres' : 'sqlite');

  if (url && isMistyped(url, driver)) {
    throw invalid(
      'store.url is neither a path nor a URL that begins with postgres://user:password@host'
    );
  }

  if (driver === 'sqlite') {
    return {
      driver,
      url: inHome(url ?? SQLITE_FILE_NAME),
      synchronous,
      cache,
    };
  }

  if (!url) {
    throw invalid('store.driver postgres needs store.url (postgres://...)');
  }

  return { driver, url, cache };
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
 * Where the config file is, and the home while neither the file nor the
 * environment names one.
 *
 * @param {{ env: NodeJS.ProcessEnv, home?: string, configFile?: string }}
 * options - The environment, and explicit config file or home
 * @returns {{ initialHome: string, configFile: string }} Absolute paths
 */
export const configLocation = ({ env, home, configFile }) => {
  const initialHome = home ? resolve(home) : resolveHome(env);

  return {
    initialHome,
    configFile: resolve(
      configFile ?? env.VESPIARY_CONFIG ?? join(initialHome, CONFIG_FILE_NAME)
    ),
  };
};

/**
 * Resolves configured paths against the home.
 *
 * @param {string} home - The absolute home
 * @returns {(path: string) => string} Makes a path absolute, relative to the
 * home unless it already is
 */
const pathsIn = home => path => (isAbsolute(path) ? path : resolve(home, path));

/**
 * The admin socket the config names, `run/vespiary.sock` by default.
 *
 * @param {BootstrapFile} file - The validated config
 * @param {(path: string) => string} inHome - Resolves a path in the home
 * @returns {string} The socket's path
 */
const adminSocket = (file, inHome) =>
  adminEndpoint(inHome(file.socket ?? join('run', 'vespiary.sock')));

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
  const { initialHome, configFile } = configLocation({ ...options, env });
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
  const inHome = pathsIn(home);
  const storeUrl = await resolveNullableRef(file.store.url, env);
  const nodeToken = await resolveNullableRef(file.cluster.nodeToken, env);
  const store = resolveStore(file.store.driver, storeUrl, inHome, file.store);

  assertClusterFits(file.cluster, store.driver);

  return {
    home,
    configFile,
    configFileFound: found,
    listen: file.listen,
    socket: adminSocket(file, inHome),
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
 * Reads a config file another user may have written: the file itself, whose
 * owner is known, up to a size. Links are followed only where all of them and
 * all around them is root's. Errors never quote the file.
 *
 * @param {string} path - The config file
 * @param {number[]} owners - The uids that may own it
 * @returns {Promise<{ raw: Record<string, unknown>, owner: number | null }>}
 * The parsed mapping (empty for a missing file) and its owner
 */
const readOwnedConfig = async (path, owners) => {
  const there = await lstatOrNull(path);
  const theirs = await othersOnTheWay(path);
  let file = path;

  if (there?.isSymbolicLink() && !theirs) {
    file = await realpath(path);
  }

  const opened = await openNoFollow(file, 'file');

  if (!opened) {
    if (there) {
      throw invalid(
        `${path} is a link or not a regular file: name the file itself with --config or VESPIARY_CONFIG`
      );
    }

    return { raw: {}, owner: null };
  }

  await using handle = opened.handle;

  if (!owners.includes(opened.uid)) {
    throw invalid(
      `${path} belongs to uid ${opened.uid}, neither root nor the owner of the data directory`
    );
  }

  const buffer = Buffer.alloc(MAX_CONFIG_BYTES + 1);
  const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);

  if (bytesRead > MAX_CONFIG_BYTES) {
    throw invalid(`${path} is larger than ${MAX_CONFIG_BYTES} bytes`);
  }

  let parsed;

  try {
    const text = buffer.toString('utf8', 0, bytesRead);

    // Comparing every key with all before it would take minutes on a hostile
    // file. The daemon refuses one that names a key twice.
    parsed = parseYaml(text, { logLevel: 'error', uniqueKeys: false }) ?? {};
  } catch {
    throw invalid(`${path} is not valid YAML`);
  }

  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw invalid(`${path}: top level must be a mapping`);
  }

  return { raw: parsed, owner: opened.uid };
};

/**
 * The plain fields of the bootstrap config that root's installers need, from
 * a data directory whose owner is another user. It resolves no `env:` or
 * `file:` reference and returns no field that can hold one.
 *
 * @param {PlainConfigOptions} options - The environment, explicit config
 * file or home, and who may own the file
 * @returns {Promise<PlainConfig>} The fields
 */
export const loadPlainConfig = async ({ owners, ...options }) => {
  const { env } = options;
  const { initialHome, configFile } = configLocation(options);
  const { raw, owner } = await readOwnedConfig(configFile, owners);
  const config = applyEnvOverrides(raw, env);

  if (options.home) {
    config.home = options.home;
  }

  const result = bootstrapFileSchema.safeParse(config);

  if (!result.success) {
    const fields = result.error.issues.map(({ path }) => path.join('.'));

    throw invalid(
      `invalid bootstrap config (${configFile}): ${[...new Set(fields)].filter(Boolean).join(', ') || 'unknown fields'}`
    );
  }

  const file = result.data;
  const home = resolve(file.home ?? initialHome);

  return {
    home,
    fileHome: typeof raw.home === 'string' ? resolve(raw.home) : null,
    configFile,
    configFileFound: owner !== null,
    owner,
    listen: file.listen,
    socket: adminSocket(file, pathsIn(home)),
    seed: file.seed,
    labels: file.cluster.labels,
    agentUser: file.executor.agentUser,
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
