import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

const ROOT = join(import.meta.dirname, '../..');

/** The folders with what a daemon runs and serves. */
const CODE_FOLDERS = ['bin', 'src', 'web'];

const BUILD_ID_LENGTH = 12;

/** How many files are read at once. */
const READ_BATCH = 32;

/**
 * Whether a file is part of the build. Tests and dotfiles are not: the npm
 * package leaves them out, and its id has to match a checkout's.
 *
 * @param {string} path - The path from the package root, with `/`
 * @returns {boolean} False for tests and dotfiles
 */
const isCode = path =>
  !path.split('/').some(part => part === '__tests__' || part.startsWith('.'));

/**
 * The files of a build.
 *
 * @param {string} root - The package root
 * @returns {Promise<string[]>} Their paths from the root with `/`, sorted
 */
const codeFiles = async root => {
  /** @type {string[]} */
  const paths = [];

  for (const folder of CODE_FOLDERS) {
    const entries = await readdir(join(root, folder), {
      recursive: true,
      withFileTypes: true,
    });

    for (const entry of entries.filter(item => item.isFile())) {
      const path = relative(root, join(entry.parentPath, entry.name));
      paths.push(path.split(sep).join('/'));
    }
  }

  return paths.filter(isCode).toSorted();
};

/**
 * A short id of the code under a package root: its files with their paths,
 * and the pinned dependencies. The same code gives the same id wherever it
 * is installed, and the id says nothing about older or newer.
 *
 * @param {string} root - The package root
 * @returns {Promise<string>} 12 hex characters
 */
export const computeBuild = async root => {
  const manifest = await readFile(join(root, 'package.json'), 'utf8');
  const { dependencies = {} } = JSON.parse(manifest);
  const hash = createHash('sha256').update(JSON.stringify(dependencies));
  const paths = await codeFiles(root);

  // Each await costs a turn of the event loop, which can take long on a busy
  // daemon, so not one file at a time.
  for (let start = 0; start < paths.length; start += READ_BATCH) {
    const files = await Promise.all(
      paths.slice(start, start + READ_BATCH).map(async path => {
        const data = await readFile(join(root, path));

        return { path, data };
      })
    );

    for (const { path, data } of files) {
      hash.update(`\0${path}\0${data.length}\0`).update(data);
    }
  }

  return hash.digest('hex').slice(0, BUILD_ID_LENGTH);
};

/**
 * The id of this process's own code. It only feeds a warning, so files that
 * cannot be read are no error.
 *
 * @returns {Promise<string | null>} The id, or null when it is not known
 */
const readOwnBuild = async () => {
  try {
    const build = await computeBuild(ROOT);

    return build;
  } catch {
    return null;
  }
};

/** @type {Promise<string | null> | undefined} */
let own;

/**
 * The build id of the code this process runs, worked out on the first call and
 * kept.
 *
 * @returns {Promise<string | null>} The id, or null when it is not known
 */
export const ownBuild = () => (own ??= readOwnBuild());
