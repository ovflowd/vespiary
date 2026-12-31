import { invalid } from '#core/errors.mjs';
import { setAt } from '#core/value-path.mjs';

/** @import { EnvOverride } from './types.d.ts' */

/**
 * Reads a non-negative integer variable.
 *
 * @param {string} value - The variable's value
 * @param {string} name - The variable's name, for the error
 * @returns {number} The integer
 */
const toInteger = (value, name) => {
  if (!/^\d+$/.test(value)) {
    throw invalid(`${name} must be a non-negative integer`);
  }

  return Number(value);
};

/**
 * Reads `true` and `false` as booleans and anything else as the proxy
 * address list Fastify accepts.
 *
 * @param {string} value - The variable's value
 * @returns {boolean | string} The trustProxy setting
 */
const toTrustProxy = value => {
  if (value === 'true') {
    return true;
  }

  return value === 'false' ? false : value;
};

/**
 * Splits a comma-separated label list, dropping blanks.
 *
 * @param {string} value - The variable's value
 * @returns {string[]} The labels
 */
const toLabels = value =>
  value
    .split(',')
    .map(label => label.trim())
    .filter(Boolean);

/**
 * Reads an empty value as "unset".
 *
 * @param {string} value - The variable's value
 * @returns {string | null} The value, or null when empty
 */
const toNullable = value => value || null;

/**
 * Reads `true` and `false`.
 *
 * @param {string} value - The variable's value
 * @param {string} name - The variable's name, for the error
 * @returns {boolean} The switch
 */
const toSwitch = (value, name) => {
  if (value !== 'true' && value !== 'false') {
    throw invalid(`${name} must be true or false`);
  }

  return value === 'true';
};

/**
 * The `VESPIARY_*` variables that override one config key each, in the order
 * they apply. `allowEmpty` variables apply even when set to an empty string.
 *
 * @type {EnvOverride[]}
 */
const ENV_OVERRIDES = [
  { name: 'VESPIARY_HOME', path: ['home'] },
  { name: 'VESPIARY_LISTEN_HOST', path: ['listen', 'host'] },
  { name: 'VESPIARY_LISTEN_PORT', path: ['listen', 'port'], parse: toInteger },
  {
    name: 'VESPIARY_TRUST_PROXY',
    path: ['listen', 'trustProxy'],
    parse: toTrustProxy,
  },
  { name: 'VESPIARY_SOCKET', path: ['socket'] },
  { name: 'VESPIARY_LOG_LEVEL', path: ['logLevel'] },
  { name: 'VESPIARY_STORE_DRIVER', path: ['store', 'driver'] },
  { name: 'VESPIARY_STORE_URL', path: ['store', 'url'] },
  { name: 'VESPIARY_STORE_CACHE', path: ['store', 'cache'], parse: toSwitch },
  { name: 'VESPIARY_CLUSTER_MODE', path: ['cluster', 'mode'] },
  { name: 'VESPIARY_NODE_NAME', path: ['cluster', 'nodeName'] },
  { name: 'VESPIARY_PRIMARY_URL', path: ['cluster', 'primaryUrl'] },
  { name: 'VESPIARY_NODE_TOKEN', path: ['cluster', 'nodeToken'] },
  { name: 'VESPIARY_NODE_TRANSPORT', path: ['cluster', 'transport'] },
  {
    name: 'VESPIARY_NODE_LABELS',
    path: ['cluster', 'labels'],
    parse: toLabels,
    allowEmpty: true,
  },
  {
    name: 'VESPIARY_NODE_CAPACITY',
    path: ['cluster', 'capacity'],
    parse: toInteger,
  },
  {
    name: 'VESPIARY_GPU_CAPACITY',
    path: ['cluster', 'gpuCapacity'],
    parse: toInteger,
  },
  {
    name: 'VESPIARY_AGENT_USER',
    path: ['executor', 'agentUser'],
    parse: toNullable,
    allowEmpty: true,
  },
  { name: 'VESPIARY_AGENT_SOCKET', path: ['executor', 'agentSocket'] },
];

/**
 * Applies `VESPIARY_LISTEN=host:port`; a bracketed IPv6 host loses its
 * brackets.
 *
 * @param {any} config - The config being built
 * @param {string} value - The variable's value
 * @returns {void}
 */
const applyListen = (config, value) => {
  const match = /^(.*):(\d+)$/.exec(value);

  if (!match) {
    throw invalid('VESPIARY_LISTEN must be host:port');
  }

  config.listen.host = match[1]?.replace(/^\[(.*)\]$/, '$1');
  config.listen.port = Number(match[2]);
};

/**
 * Applies the master key variables: the key itself wins over a key file.
 *
 * @param {any} config - The config being built
 * @param {NodeJS.ProcessEnv} env - The environment
 * @returns {void}
 */
const applyMasterKey = (config, env) => {
  if (env.VESPIARY_MASTER_KEY) {
    config.masterKey = { env: 'VESPIARY_MASTER_KEY' };
  } else if (env.VESPIARY_MASTER_KEY_FILE) {
    config.masterKey = { file: env.VESPIARY_MASTER_KEY_FILE };
  }
};

/**
 * Overlays the `VESPIARY_*` environment variables on the config file.
 *
 * @param {Record<string, unknown>} raw - The parsed config file
 * @param {NodeJS.ProcessEnv} env - The environment
 * @returns {any} A copy of `raw` with the overrides applied, not yet validated
 */
export const applyEnvOverrides = (raw, env) => {
  /** @type {any} */
  const config = structuredClone(raw);

  config.listen ??= {};
  config.store ??= {};
  config.cluster ??= {};

  if (env.VESPIARY_LISTEN) {
    applyListen(config, env.VESPIARY_LISTEN);
  }

  for (const { name, path, parse, allowEmpty } of ENV_OVERRIDES) {
    const value = env[name];

    if (value === undefined || (value === '' && !allowEmpty)) {
      continue;
    }

    setAt(config, path, parse ? parse(value, name) : value);
  }

  applyMasterKey(config, env);

  return config;
};
