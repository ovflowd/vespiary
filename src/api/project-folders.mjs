import { realpath, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

import { isInside } from '#cluster/files/guard.mjs';
import { invalid } from '#core/errors.mjs';
import { isNotFound } from '#core/file-entry.mjs';

/** @import { Project } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */

/**
 * Resolve even the existing prefix of a folder only present on another node.
 * @param {string} path - Absolute path
 * @returns {Promise<string>} Path with local symlinks resolved
 */
async function canonical(path) {
  try {
    return await realpath(path);
  } catch (error) {
    const parent = dirname(path);
    if (!isNotFound(error) || parent === path) {
      throw invalid(
        'Cannot check the project folder. Choose an accessible folder.'
      );
    }
    const root = await canonical(parent);
    return join(root, basename(path));
  }
}

/**
 * Whether two resolved folders share a tree in either direction.
 * @param {string} a - First folder
 * @param {string} b - Second folder
 * @returns {boolean} Whether one contains the other
 */
const overlaps = (a, b) =>
  isInside(a, b, process.platform) || isInside(b, a, process.platform);

/**
 * Check owner-supplied folders only. Clones and remote copies belong in home.
 * @param {ModuleContext['config']} config - Node configuration
 * @param {string} source - Local project folder
 * @returns {Promise<string>} Resolved folder
 */
export async function checkProjectFolder(config, source) {
  if (config.cluster.mode === 'standalone') {
    const info = await stat(source).catch(() => null);
    if (!info?.isDirectory()) {
      throw invalid(`${source} is not a folder on this machine`);
    }
  }

  return assertSeparateFolder(config, source);
}

/**
 * Refuse a folder that shares a tree with Vespiary's own. It need not exist: a
 * seed may name one that another node has.
 * @param {ModuleContext['config']} config - Node configuration
 * @param {string} source - Local project folder
 * @returns {Promise<string>} Resolved folder
 */
export async function assertSeparateFolder(config, source) {
  const folder = await canonical(source);
  // `..` after a link leads elsewhere once a path is joined to this one.
  const joined = await canonical(resolve(source));
  const file = await canonical(config.configFile);
  for (const path of new Set([
    config.home,
    dirname(config.configFile),
    dirname(file),
  ])) {
    const own = await canonical(path);
    if (overlaps(folder, own) || overlaps(joined, own)) {
      throw invalid(
        "This folder overlaps Vespiary's data or config folder. Choose a separate folder."
      );
    }
  }
  return folder;
}

/**
 * Return warnings only to the admin adding the project, never on later reads.
 * @param {ModuleContext} ctx - The daemon
 * @param {Parameters<ModuleContext['services']['projects']['create']>[0]} input - Project details
 * @param {Parameters<ModuleContext['services']['projects']['create']>[1]} [options] - What
 * confirms rules that loosen the instance's
 * @returns {Promise<Project & { warning?: string }>} The project, with a warning
 * when its folder overlaps another's
 */
export async function registerProject(ctx, input, options) {
  const { projects } = ctx.services;
  if (input.sourceKind !== 'path' || typeof input.source !== 'string') {
    return projects.create(input, options);
  }

  const folder = await checkProjectFolder(ctx.config, input.source);
  const existing = await projects.list();
  const names = [];
  for (const other of existing) {
    if (other.sourceKind === 'path') {
      // An inaccessible old project should not prevent adding a new one.
      const path = await canonical(other.source).catch(() =>
        resolve(other.source)
      );
      if (overlaps(folder, path)) {
        names.push(other.name);
      }
    }
  }
  const project = await projects.create(input, options);
  return names.length
    ? {
        ...project,
        warning: `This folder overlaps ${names.join(', ')}. Someone limited to one project may reach another project's files.`,
      }
    : project;
}
