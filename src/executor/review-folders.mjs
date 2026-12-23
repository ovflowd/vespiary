import { basename, dirname, join, relative, sep } from 'node:path';

import { CLI_ENTRY } from '#core/shell.mjs';

/** What a review reads in Vespiary's home, besides its own job. */
const READ = ['.local', '.opencode', 'bin', 'repos', 'worktrees'];

/**
 * Builds Vespiary's home again in a review's sandbox. Bubblewrap 0.12 opens each
 * folder above a writable one for reading, which the agent user may not do with
 * the home. An empty one in its place belongs to the sandbox. What the review
 * reads there is put back.
 *
 * @param {string} scratch - The writable folder, somewhere in `<home>/jobs/<id>`
 * @returns {string[]} Bubblewrap arguments, none for a folder elsewhere
 */
export const rebuiltHome = scratch => {
  let job = scratch;
  while (basename(dirname(job)) !== 'jobs') {
    if (job === dirname(job)) {
      return [];
    }
    job = dirname(job);
  }
  const home = dirname(dirname(job));
  const programs = [process.execPath, CLI_ENTRY]
    .map(file => relative(home, file).split(sep)[0])
    .filter(name => name && name !== '..');
  return [
    '--tmpfs',
    home,
    ...[...new Set([...READ, ...programs])]
      .map(name => join(home, name))
      .flatMap(path => ['--ro-bind-try', path, path]),
    '--ro-bind',
    job,
    job,
  ];
};
