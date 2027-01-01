/**
 * What a launcher's unit made of its user, asked from inside the unit: only
 * there does it show which groups the process has, what is left of the data
 * folder and what the user could change.
 */
import { constants } from 'node:fs';
import { access, readdir } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join } from 'node:path';

import { LAUNCHER_NAMES_MAX } from './constants.mjs';

/** @import { LauncherIdentity } from './wrapper-types.d.ts' */

/**
 * @param {string} path - A file or folder
 * @returns {Promise<boolean>} Whether this user may change it
 */
const isWritable = async path => {
  try {
    await access(path, constants.W_OK);

    return true;
  } catch {
    return false;
  }
};

/**
 * @param {string} home - Vespiary's home
 * @returns {Promise<string[] | null>} What is in it, or null when this user
 * cannot list it
 */
const namesIn = async home => {
  try {
    const names = await readdir(home);

    return names.toSorted().slice(0, LAUNCHER_NAMES_MAX);
  } catch {
    return null;
  }
};

/**
 * Looks one level deep only: the data folder, what it shows, and the folders
 * programs are started from.
 *
 * @param {string} home - Vespiary's home
 * @param {NodeJS.ProcessEnv} env - The launcher's own environment, for PATH
 * @returns {Promise<LauncherIdentity>} The groups, the names and what of them
 * is writable
 */
export const launcherIdentity = async (home, env) => {
  const shown = await namesIn(home);
  const programs = (env.PATH ?? '').split(delimiter).filter(isAbsolute);
  const paths = new Set([
    home,
    ...(shown ?? []).map(name => join(home, name)),
    ...programs,
    dirname(process.execPath),
  ]);
  const writable = [];
  for (const path of paths) {
    const open = await isWritable(path);
    if (open) {
      writable.push(path);
    }
  }

  return {
    gid: process.getgid?.() ?? null,
    groups: process.getgroups?.() ?? [],
    shown,
    writable: writable.slice(0, LAUNCHER_NAMES_MAX),
  };
};
