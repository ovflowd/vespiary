import { constants } from 'node:fs';
import {
  copyFile,
  mkdir,
  open,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';

import { conflict, invalid } from '#core/errors.mjs';
import { runCommand } from '#core/process.mjs';

import {
  COMMIT_MEMORY_MS,
  MAX_NAME_CLASHES,
  STALE_PART_MS,
  XATTR_COMMAND,
  XATTR_TIMEOUT_MS,
} from './constants.mjs';
import { checkDropName, clashName } from './guard.mjs';
import { rootFor, sha256File, spend, usedBytes } from './roots.mjs';

/** @import { ShareState } from './types.d.ts' */

const INBOX = new Set(['inbox']);

/**
 * Marks a drop as downloaded from elsewhere, so the system warns before it
 * is opened: Mark of the Web on Windows, quarantine on macOS.
 *
 * @param {ShareState} state - The share
 * @param {string} path - The new file
 * @returns {Promise<boolean>} Whether the mark was set
 */
const markForeign = async (state, path) => {
  if (state.platform === 'win32') {
    try {
      await writeFile(
        `${path}:Zone.Identifier`,
        '[ZoneTransfer]\r\nZoneId=3\r\n'
      );

      return true;
    } catch {
      return false;
    }
  }

  if (state.platform !== 'darwin') {
    return false;
  }

  const seconds = Math.floor(state.clock.now() / 1000).toString(16);
  const run = await runCommand(
    XATTR_COMMAND,
    ['-w', 'com.apple.quarantine', `0081;${seconds};Vespiary;`, path],
    { env: {}, timeoutMs: XATTR_TIMEOUT_MS }
  );

  return run.code === 0;
};

/**
 * Removes staged parts nobody committed within a day.
 *
 * @param {ShareState} state - The share
 * @returns {Promise<void>}
 */
const pruneParts = async state => {
  const dir = state.options.stagingDir;
  const names = await readdir(dir).catch(() => []);

  for (const name of names) {
    const part = state.paths.join(dir, name);
    const info = await stat(part).catch(() => null);

    if (info && state.clock.now() - info.mtimeMs > STALE_PART_MS) {
      await rm(part, { force: true });
    }
  }
};

/**
 * Copies a staged part to the first free name, never over an existing
 * file.
 *
 * @param {ShareState} state - The share
 * @param {{ part: string, dir: string, name: string }} drop - The staged
 * part, the inbox and the wanted name
 * @returns {Promise<{ name: string, path: string }>} Where it landed
 */
const createOnly = async (state, { part, dir, name }) => {
  for (let n = 0; n <= MAX_NAME_CLASHES; n += 1) {
    const candidate = n === 0 ? name : clashName(name, n);
    const path = state.paths.join(dir, candidate);

    try {
      await copyFile(part, path, constants.COPYFILE_EXCL);

      return { name: candidate, path };
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EEXIST') {
        throw error;
      }
    }
  }

  throw conflict(`too many files named like ${name} already`);
};

/**
 * Where a drop is staged.
 *
 * @param {ShareState} state - The share
 * @param {string} upload - The drop's id
 * @returns {string} The part's path
 */
const partOf = (state, upload) =>
  state.paths.join(state.options.stagingDir, `${upload}.part`);

/**
 * Stages one chunk of a drop. Writing the same chunk again is harmless, so a
 * resent call changes nothing.
 *
 * @param {ShareState} state - The share
 * @param {{ root: string, upload: string, offset: number, size: number, data: string }}
 * params - The inbox, the drop's id, where the chunk goes, the drop's full
 * size and the bytes as base64
 * @returns {Promise<{ received: number }>} How many bytes are staged
 */
export const writeChunk = async (state, params) => {
  const root = await rootFor(state, params.root, INBOX);
  const bytes = Buffer.from(params.data, 'base64');

  if (params.size > root.maxFileBytes) {
    throw conflict(`the drop is larger than root ${root.name} allows`);
  }

  if (params.offset + bytes.length > params.size) {
    throw invalid('the chunk runs past the drop size');
  }

  await mkdir(state.options.stagingDir, { recursive: true, mode: 0o700 });

  if (params.offset === 0) {
    await pruneParts(state);
  }

  const part = partOf(state, params.upload);
  const staged = await stat(part).catch(() => null);

  if ((staged?.size ?? 0) < params.offset) {
    throw conflict('a chunk before this one is missing');
  }

  const handle = await open(part, staged ? 'r+' : 'wx', 0o600);

  try {
    await handle.write(bytes, 0, bytes.length, params.offset);
  } finally {
    await handle.close();
  }

  return { received: params.offset + bytes.length };
};

/**
 * Forgets finished drops older than the memory window.
 *
 * @param {ShareState} state - The share
 * @returns {void}
 */
const forgetCommits = state => {
  for (const [id, done] of state.commits) {
    if (state.clock.now() - done.at > COMMIT_MEMORY_MS) {
      state.commits.delete(id);
    }
  }
};

/**
 * Turns a staged drop into a new file in an inbox root after checking its
 * size and sha256. Never overwrites: a clash gets `name (n).ext`. A commit
 * resent for the same drop answers what the first one did.
 *
 * @param {ShareState} state - The share
 * @param {{ root: string, upload: string, name: string, size: number, sha256: string }}
 * params - The inbox, the drop's id, its name, size and sha256
 * @returns {Promise<Record<string, unknown>>} The name it got, its size,
 * sha256 and whether it was marked as foreign
 */
export const commitDrop = async (state, params) => {
  forgetCommits(state);

  const done = state.commits.get(params.upload);

  if (done) {
    return done.result;
  }

  const root = await rootFor(state, params.root, INBOX);
  const name = checkDropName(params.name, state.deny, state.platform);
  const part = partOf(state, params.upload);
  const staged = await stat(part).catch(() => null);

  if (!staged || staged.size !== params.size) {
    throw conflict('the staged drop is incomplete');
  }

  const sha256 = await sha256File(part);

  if (sha256 !== params.sha256) {
    await rm(part, { force: true });

    throw conflict('the staged drop does not match its sha256');
  }

  const used = await usedBytes(state, root.real);

  if (used + params.size > state.limits.inboxQuotaBytes) {
    throw conflict(`root ${root.name} is over its quota`);
  }

  spend(state, params.size);

  const landed = await createOnly(state, { part, dir: root.real, name });

  await rm(part, { force: true });

  const marked = await markForeign(state, landed.path);
  const result = {
    root: root.name,
    name: landed.name,
    size: params.size,
    sha256,
    marked,
  };

  state.commits.set(params.upload, { at: state.clock.now(), result });

  return result;
};
