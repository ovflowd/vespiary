import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { pathExists } from '#core/file-entry.mjs';
import { createPaths } from '#core/paths.mjs';
import { scanClone } from '#executor/clone-damage.mjs';

/** @import { BootstrapConfig } from '#config/types.d.ts' */
/** @import { Check } from '../types.d.ts' */

/** How many damaged files the check names. */
const NAMED_MAX = 5;

/**
 * Whether a machine that stopped left a file of a project's clone empty or cut
 * off. It reads sizes and refs, not what the files hold, and changes nothing.
 *
 * @param {BootstrapConfig} config - The bootstrap config
 * @returns {Promise<Check>} The check
 */
export const clonesCheck = async ({ home }) => {
  const base = { id: 'clones', label: 'project clones' };
  const { reposDir } = createPaths(home);
  /** @type {string[]} */
  const damaged = [];
  try {
    const projects = await readdir(reposDir).catch(error => {
      if (error.code !== 'ENOENT') {
        throw error;
      }
      return [];
    });
    for (const project of projects) {
      const gitDir = join(reposDir, project, '.git');
      const cloned = await pathExists(gitDir);
      if (cloned) {
        await scanClone(gitDir, ({ path }) => {
          damaged.push(`${project}: ${path}`);
        });
      }
    }
  } catch (error) {
    const { message } = /** @type {Error} */ (error);
    return { ...base, status: 'skip', detail: message };
  }

  if (damaged.length === 0) {
    return { ...base, status: 'ok', detail: 'no empty or broken file' };
  }

  return {
    ...base,
    status: 'fail',
    detail: `${damaged.length} empty or broken files, such as ${damaged.slice(0, NAMED_MAX).join(', ')}. For a git project, the first job after the daemon starts that is not a review moves them aside and downloads the objects again`,
    data: { files: damaged },
  };
};
