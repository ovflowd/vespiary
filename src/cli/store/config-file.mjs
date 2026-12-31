import { lstat, rm } from 'node:fs/promises';

import { parseDocument } from 'yaml';

import { writeFileAtomic } from '#core/atomic-write.mjs';
import { invalid } from '#core/errors.mjs';
import { lstatOrNull, readFileOrNull } from '#core/fs.mjs';

/** @import { BootstrapConfig } from '#config/types.d.ts' */
/** @import { ConfigChange, StoreSpec } from './types.d.ts' */

/**
 * Why config.yaml cannot say which store to use from now on.
 *
 * @param {string} file - config.yaml
 * @param {NodeJS.ProcessEnv} env - The environment
 * @returns {Promise<string | null>} The reason, or null when it can
 */
const cannotWrite = async (file, env) => {
  if (env.VESPIARY_STORE_URL || env.VESPIARY_STORE_DRIVER) {
    return 'the environment sets the store (VESPIARY_STORE_DRIVER, VESPIARY_STORE_URL)';
  }

  const info = await lstatOrNull(file);

  const foreign = process.getuid && info?.uid !== process.getuid();

  if (info && (!info.isFile() || foreign)) {
    return `${file} is a link or belongs to another user`;
  }

  return null;
};

/**
 * What writing the store into config.yaml will do, without doing it.
 *
 * @param {BootstrapConfig} config - The config in use
 * @param {NodeJS.ProcessEnv} env - The environment
 * @returns {Promise<ConfigChange>} Whether it will be written, and what the
 * file holds now
 */
export const planStore = async ({ configFile }, env) => {
  const reason = await cannotWrite(configFile, env);
  const before = await readFileOrNull(configFile);

  return { written: !reason, reason, before };
};

/**
 * Writes the store into config.yaml, keeping the rest of the file.
 *
 * @param {BootstrapConfig} config - The config in use
 * @param {StoreSpec} store - The store from now on
 * @param {NodeJS.ProcessEnv} env - The environment
 * @returns {Promise<ConfigChange>} Whether it was written, and what the file
 * held before
 */
export const writeStore = async (config, { driver, written }, env) => {
  const { configFile } = config;
  const change = await planStore(config, env);
  const { before } = change;

  if (!change.written) {
    return change;
  }

  const document = parseDocument(before ?? '');

  if (document.errors.length > 0) {
    throw invalid(`${configFile} is not valid YAML`);
  }

  document.setIn(['store', 'driver'], driver);

  if (written === null) {
    document.deleteIn(['store', 'url']);
  } else {
    document.setIn(['store', 'url'], written);
  }

  const info = await lstatOrNull(configFile);
  await writeFileAtomic(configFile, String(document), {
    mode: info ? info.mode & 0o777 : 0o600,
  });

  return change;
};

/**
 * Puts config.yaml back as it was.
 *
 * @param {string} file - config.yaml
 * @param {string | null} before - What it held, or null when there was none
 * @returns {Promise<void>}
 */
export const restoreConfig = async (file, before) => {
  if (before === null) {
    await rm(file, { force: true });

    return;
  }

  const info = await lstat(file);
  await writeFileAtomic(file, before, { mode: info.mode & 0o777 });
};
