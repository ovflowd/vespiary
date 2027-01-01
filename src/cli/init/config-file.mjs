import { readFile, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

import { bootstrapFileSchema } from '#config/bootstrap-schema.mjs';
import {
  loadBootstrapConfig,
  writeBootstrapConfig,
} from '#config/bootstrap.mjs';
import { mergePatch } from '#config/merge-patch.mjs';
import { isPlainObject } from '#config/plain-object.mjs';
import { writeFileAtomic } from '#core/atomic-write.mjs';
import { invalid } from '#core/errors.mjs';
import { isNotFound } from '#core/file-entry.mjs';
import { resolveHome } from '#core/paths.mjs';
import { leftBehind } from '#store/left-behind.mjs';
import {
  placeholderPassword,
  storeExposure,
} from '#store/postgres-exposure.mjs';

import { SERVICE_KINDS } from '../constants.mjs';

/** @import { InitFile, InitInput } from '../types.d.ts' */

/**
 * The optional `init:` mapping of an init file; everything else in the file is
 * bootstrap config.
 */
const initSectionSchema = z
  .strictObject({
    nonInteractive: z.boolean().optional(),
    installAgents: z.array(z.string().min(1)).optional(),
    service: z.enum(SERVICE_KINDS).optional(),
    owner: z
      .strictObject({
        name: z.string().min(1),
        identities: z.record(z.string(), z.array(z.string().min(1))).optional(),
      })
      .optional(),
  })
  .default({});

/**
 * Parses a YAML file whose top level must be a mapping.
 *
 * @param {string} path - The file, for error messages
 * @param {string} text - Its text
 * @returns {Record<string, any>} The mapping (empty for an empty file)
 */
const parseMapping = (path, text) => {
  const parsed = parseYaml(text) ?? {};

  if (!isPlainObject(parsed)) {
    throw invalid(`${path}: top level must be a mapping`);
  }

  return parsed;
};

/**
 * Reads and validates an init file: the bootstrap config shape plus an
 * optional `init:` mapping.
 *
 * @param {string} path - The init file
 * @returns {Promise<InitFile>} The bootstrap part and the init section
 */
export const readInitFile = async path => {
  let text;

  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    throw invalid(
      `cannot read ${path}: ${/** @type {Error} */ (error).message}`,
      undefined,
      error
    );
  }

  const { init, ...bootstrap } = parseMapping(path, text);
  const checked = bootstrapFileSchema.safeParse(bootstrap);

  if (!checked.success) {
    throw invalid(`${path}: ${z.prettifyError(checked.error)}`);
  }

  const initSection = initSectionSchema.safeParse(init);

  if (!initSection.success) {
    throw invalid(`${path}: init: ${z.prettifyError(initSection.error)}`);
  }

  return { path, bootstrap, init: initSection.data };
};

/**
 * The current config.yaml.
 *
 * @param {string} path - The config file
 * @returns {Promise<Record<string, any> | null>} Its mapping, or null when it
 * does not exist
 */
export const readExistingConfig = async path => {
  try {
    const text = await readFile(path, 'utf8');

    return parseMapping(path, text);
  } catch (error) {
    if (isNotFound(error)) {
      return null;
    }

    throw error;
  }
};

/**
 * The `cluster:` overrides the flags ask for.
 *
 * @param {InitInput} input - The init input
 * @returns {Record<string, unknown> | undefined} The overrides, if any
 */
const clusterOverrides = input => {
  const { cluster, nodeName, labels, capacity, capabilities } = input;

  if (
    !cluster &&
    !nodeName &&
    !labels &&
    capacity === undefined &&
    !capabilities
  ) {
    return undefined;
  }

  return {
    ...(cluster ? { mode: cluster } : {}),
    ...(nodeName ? { nodeName } : {}),
    ...(labels ? { labels } : {}),
    ...(capacity === undefined ? {} : { capacity }),
    ...(capabilities ? { capabilities } : {}),
  };
};

/**
 * The config.yaml after init: the existing file, then the init file, then
 * flags (flags win). Joining a primary also stores the node token in a file
 * the config refers to.
 *
 * @param {Record<string, unknown> | null} existing - The current config
 * @param {InitInput} input - The init input
 * @param {string} home - The data directory
 * @returns {Promise<Record<string, any>>} The merged config
 */
export const mergedConfig = async (existing, input, home) => {
  const config = /** @type {Record<string, any>} */ (
    mergePatch(existing ?? {}, input.file?.bootstrap ?? {})
  );

  delete config.home;

  /** @type {Record<string, any>} */
  const overrides = {};

  if (input.listen) {
    overrides.listen = input.listen;
  }

  if (input.store) {
    overrides.store = input.store;
  }

  const cluster = clusterOverrides(input);

  if (cluster) {
    overrides.cluster = cluster;
  }

  if (input.join) {
    const tokenFile = join(home, 'node-token');

    await writeFileAtomic(tokenFile, `${input.join.token}\n`, { mode: 0o600 });
    overrides.cluster = {
      ...overrides.cluster,
      mode: 'satellite',
      primaryUrl: input.join.url,
      nodeToken: `file:${tokenFile}`,
    };
  }

  return /** @type {Record<string, any>} */ (mergePatch(config, overrides));
};

/**
 * Writes config.yaml only once the merged result loads (schema and
 * cross-field rules), so a rejected flag combination is never persisted and
 * merged back into every later run. A new installation may not start with a
 * database that others on the way can read.
 *
 * @param {string} configFile - The config file
 * @param {Record<string, unknown>} config - The merged config
 * @param {{ env: NodeJS.ProcessEnv, home: string, created?: boolean }} options
 * - The environment and data directory to load it with, and whether there was
 * no config before
 * @returns {Promise<void>}
 */
export const writeCheckedConfig = async (
  configFile,
  config,
  { env, home, created = false }
) => {
  const staged = join(dirname(configFile), `.${basename(configFile)}.init`);

  try {
    await writeBootstrapConfig(staged, config);
    const { store } = await loadBootstrapConfig({
      env,
      configFile: staged,
      home,
    });
    let refused =
      placeholderPassword(store) || (created && storeExposure(store));

    if (!refused) {
      refused = await leftBehind(store, home);
    }

    if (refused) {
      throw invalid(refused);
    }
  } finally {
    await rm(staged, { force: true });
  }

  await writeBootstrapConfig(configFile, config);
};

/**
 * The config file init writes for a data directory.
 *
 * @param {string} home - The data directory
 * @param {NodeJS.ProcessEnv} env - The environment, for VESPIARY_CONFIG
 * @returns {string} The absolute config file path
 */
export const initConfigFile = (home, env) =>
  resolve(env.VESPIARY_CONFIG ?? join(home, 'config.yaml'));

/**
 * The data directory: the flag, the init file's `home`, or the default.
 *
 * @param {InitInput} input - The init input
 * @param {NodeJS.ProcessEnv} env - The environment
 * @returns {string} The absolute data directory
 */
export const initHome = (input, env) => {
  const fileHome = input.file?.bootstrap.home;

  return resolve(
    input.home ?? (typeof fileHome === 'string' ? fileHome : resolveHome(env))
  );
};
