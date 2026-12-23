/**
 * Another job, while the daemon clones: it writes into every Git folder below
 * `repos/` as soon as it can. All tests run as one user, so it asks the modes
 * what the daemon's group may do, and goes no further.
 *
 * Arguments: Vespiary's home, the settings and the attributes to write, and the
 * file that lists where it got in.
 */
import {
  appendFileSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

const [home = '', settings = '', attributes = '', log = ''] =
  process.argv.slice(2);
const repos = join(home, 'repos');
/** The daemon's Git waits as long as this is there. */
const ask = join(dirname(log), 'ask');

/**
 * @param {string} path - Below the home
 * @returns {number} What its group may do, 0 for something that is gone
 */
const groupBits = path => {
  const info = lstatSync(path, { throwIfNoEntry: false });
  return info && !info.isSymbolicLink() ? (info.mode >> 3) & 7 : 0;
};

/**
 * @param {string} dir - Below the home
 * @returns {boolean} Whether the group gets into it
 */
const enters = dir =>
  Boolean(groupBits(dir) & 1) && (dir === home || enters(dirname(dir)));

/**
 * @param {string} path - Where it got in
 * @param {() => void} write - The change
 */
const got = (path, write) => {
  write();
  appendFileSync(log, `${path.slice(repos.length + 1)}\n`);
};

/** @param {string} gitDir - Of a clone, at any stage */
const plant = gitDir => {
  if (!enters(gitDir)) {
    return;
  }
  for (const [name, text] of [
    ['config', settings],
    ['info/exclude', '# from a job\n'],
  ]) {
    const file = join(gitDir, String(name));
    if (
      groupBits(file) & 2 &&
      enters(dirname(file)) &&
      !readFileSync(file, 'utf8').includes(String(text))
    ) {
      got(file, () => appendFileSync(file, String(text)));
    }
  }
  for (const [dir, name, text] of [
    ['info', 'attributes', attributes],
    ['hooks', 'post-checkout', '#!/bin/sh\n'],
  ]) {
    const file = join(gitDir, String(dir), String(name));
    if ((groupBits(dirname(file)) & 3) === 3 && !existsSync(file)) {
      got(file, () => writeFileSync(file, String(text)));
    }
  }
};

/**
 * @param {string} dir - Where clones are, or one of them
 * @returns {string[]} The folders in it
 */
const below = dir =>
  readdirSync(dir).flatMap(name =>
    lstatSync(join(dir, name), { throwIfNoEntry: false })?.isDirectory()
      ? [join(dir, name)]
      : []
  );

process.send?.('ready');
while (true) {
  const asked = existsSync(ask);
  try {
    // A job sees the paths of the daemon's Git in the list of processes, so
    // it does not need to list the folders.
    for (const repo of below(repos)) {
      for (const dir of [repo, ...below(repo)]) {
        plant(dir);
        plant(join(dir, '.git'));
      }
    }
  } catch (error) {
    // Git and the daemon move and remove files meanwhile.
    const { code } = /** @type {NodeJS.ErrnoException} */ (error);
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      throw error;
    }
    continue;
  }
  if (asked) {
    rmSync(ask, { force: true });
  }
}
