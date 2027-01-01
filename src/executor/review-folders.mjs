import { accessSync, constants, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';

import { CLI_ENTRY } from '#core/shell.mjs';

/** What a review reads in Vespiary's home, besides its own job. */
const READ = ['.local', '.opencode', 'bin', 'repos', 'worktrees'];

/**
 * @param {string} path - An absolute path
 * @param {string} folder - An absolute folder
 * @returns {boolean} Whether the path is the folder or lies in it
 */
const isWithin = (path, folder) =>
  path === folder || path.startsWith(join(folder, sep));

/**
 * The uppermost folder above Vespiary's home that this user may not read, or
 * the home. A data directory such as ~/.local/share/vespiary has those of its
 * user above it, which the agent user may only pass through.
 *
 * @param {string} home - Vespiary's home
 * @returns {string} The folder to build again
 */
const closedFolder = home => {
  const above = [];
  for (let dir = dirname(home); dir !== dirname(dir); dir = dirname(dir)) {
    above.unshift(dir);
  }
  const closed = above.find(dir => {
    try {
      accessSync(dir, constants.R_OK);
      return false;
    } catch (error) {
      return /** @type {NodeJS.ErrnoException} */ (error).code === 'EACCES';
    }
  });

  return closed ?? home;
};

/**
 * @param {string} path - A path
 * @returns {string} Where it leads, or itself when that cannot be told
 */
const realOf = path => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/**
 * @param {string} dir - A folder, or anything else
 * @returns {string[]} The links in it
 */
const linksIn = dir => {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isSymbolicLink())
      .map(entry => join(dir, entry.name));
  } catch {
    return [];
  }
};

/**
 * What a review runs from the folder that is built again, outside Vespiary's
 * home: for each program and folder of programs, and what its links lead to,
 * the first folder on the way that does not hold the home.
 *
 * @param {string} top - The folder that is built again
 * @param {string} home - Vespiary's home
 * @param {string[]} programs - Programs and folders of them
 * @returns {string[]} The folders and files to put back
 */
const putBack = (top, home, programs) => {
  const files = programs.filter(isAbsolute).flatMap(path => {
    const real = realOf(path);

    // /usr/local/bin can link a CLI into the home that is built again.
    return [path, real, ...linksIn(real).map(realOf)];
  });
  const found = files
    .filter(file => isWithin(file, top) && !isWithin(file, home))
    .map(file => {
      let dir = top;
      for (const name of relative(top, file).split(sep)) {
        dir = join(dir, name);
        if (!isWithin(home, dir)) {
          break;
        }
      }
      return dir;
    });

  // A link to a folder above the home would show it again under another name.
  const realHome = realOf(home);
  return [...new Set(found)].filter(
    dir => !isWithin(home, dir) && !isWithin(realHome, realOf(dir))
  );
};

/**
 * Builds Vespiary's home again in a review's sandbox, from the uppermost folder
 * the agent user may not read. Bubblewrap 0.12 opens each folder above a mount
 * for reading. An empty one in its place belongs to the sandbox. What the review
 * reads and runs there is put back.
 *
 * @param {string} scratch - The writable folder, somewhere in `<home>/jobs/<id>`
 * @param {string[]} [programs] - Programs the review runs, and folders of them
 * @returns {string[]} Bubblewrap arguments, none for a folder elsewhere
 */
export const rebuiltHome = (scratch, programs = []) => {
  let job = scratch;
  while (basename(dirname(job)) !== 'jobs') {
    if (job === dirname(job)) {
      return [];
    }
    job = dirname(job);
  }
  const home = dirname(dirname(job));
  const top = closedFolder(home);
  const own = [process.execPath, CLI_ENTRY]
    .map(file => relative(home, file).split(sep)[0])
    .filter(name => name && name !== '..');
  const around =
    top === home
      ? []
      : putBack(top, home, [...programs, process.execPath, CLI_ENTRY]);
  const inside = [...new Set([...READ, ...own])].map(name => join(home, name));

  return [
    '--tmpfs',
    top,
    ...[...around, ...inside].flatMap(path => ['--ro-bind-try', path, path]),
    '--ro-bind',
    job,
    job,
  ];
};
