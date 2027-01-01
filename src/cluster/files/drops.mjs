import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, rm, writeFile } from 'node:fs/promises';

import { conflict, invalid } from '#core/errors.mjs';
import { isNotFound } from '#core/file-entry.mjs';
import { runCommand } from '#core/process.mjs';

import {
  COMMIT_MEMORY_MS,
  MAX_NAME_CLASHES,
  STALE_PART_MS,
  XATTR_COMMAND,
  XATTR_TIMEOUT_MS,
} from './constants.mjs';
import { checkDirectory, pinDirectory } from './directory.mjs';
import { checkDropName, clashName } from './guard.mjs';
import { sha256Of, rootFor, spend, usedBytes } from './roots.mjs';

/** @import { FileHandle } from 'node:fs/promises' */
/** @import { ShareState, SharedRoot } from './types.d.ts' */

/**
 * @typedef {{ part: string, root: SharedRoot & { real: string }, name: string, size: number, sha256: string, spent?: boolean }}
 * LandingDrop - A checked drop; `spent` when its bytes already counted
 * against the daily budget
 */

/** The modes a drop may land in. */
export const INBOX = new Set(['inbox']);

// Windows has neither flag. There O_EXCL still refuses a planted link when a
// file is created (a first chunk, the inbox copy), but opening an existing
// part follows one; the staging dir is private to the daemon's user.
// O_NONBLOCK keeps a FIFO at a part's path from hanging the open: it is
// refused as not a regular file instead.
const NOFOLLOW = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const PART_FLAGS = constants.O_RDWR | NOFOLLOW;
const NEW_FLAGS =
  constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW;
const COPY_BYTES = 1024 * 1024;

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
 * @param {string} dir - Pinned staging directory
 * @returns {Promise<void>}
 */
const pruneParts = async (state, dir) => {
  const names = await readdir(dir).catch(() => []);

  for (const name of names) {
    const part = state.paths.join(dir, name);
    const info = await lstat(part).catch(() => null);

    if (info && state.clock.now() - info.mtimeMs > STALE_PART_MS) {
      await rm(part, { force: true });
    }
  }
};

/**
 * Copies an open staged part into a new file and hashes the bytes as they
 * are copied, so a part changed after it was checked shows up as a sha256
 * that no longer matches.
 *
 * @param {FileHandle} source - The staged part
 * @param {FileHandle} target - The new file
 * @returns {Promise<string>} The sha256 of the bytes copied
 */
export const copyHashed = async (source, target) => {
  const hash = createHash('sha256');
  const buffer = Buffer.alloc(COPY_BYTES);

  for (let position = 0; ;) {
    const { bytesRead } = await source.read(buffer, 0, COPY_BYTES, position);

    if (bytesRead === 0) {
      return hash.digest('hex');
    }

    const bytes = buffer.subarray(0, bytesRead);

    // write may take fewer bytes than it was given; the rest must still land.
    for (let written = 0; written < bytesRead;) {
      const result = await target.write(bytes, written);

      written += result.bytesWritten;
    }

    hash.update(bytes);
    position += bytesRead;
  }
};

/**
 * Removes a file this commit created, only while the path still names it:
 * in a shared inbox, someone may have moved it and put their own file there.
 *
 * @param {FileHandle} handle - The created file, still open
 * @param {string} path - Where it was created
 * @returns {Promise<void>}
 */
export const removeCreated = async (handle, path) => {
  const created = await handle.stat();
  const current = await lstat(path).catch(() => null);

  if (current?.ino === created.ino && current.dev === created.dev) {
    await rm(path, { force: true });
  }
};

/**
 * Creates a new file at the first free name and copies the open staged part
 * into it, never over an existing file or through a symlink planted in the
 * inbox.
 *
 * @param {ShareState} state - The share
 * @param {{ source: FileHandle, dir: string, name: string, sha256: string }}
 * drop - The open staged part, the inbox, the wanted name and the sha256
 * the copy must have
 * @returns {Promise<{ name: string, path: string }>} Where it landed
 */
const createOnly = async (state, { source, dir, name, sha256 }) => {
  for (let n = 0; n <= MAX_NAME_CLASHES; n += 1) {
    const candidate = n === 0 ? name : clashName(name, n);
    const path = state.paths.join(dir, candidate);
    let target;

    try {
      await checkDirectory(dir);
      target = await open(path, NEW_FLAGS, 0o600);
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EEXIST') {
        throw error;
      }

      continue;
    }

    let copied = null;

    try {
      copied = await copyHashed(source, target);
    } finally {
      if (copied !== sha256) {
        await removeCreated(target, path);
      }

      await target.close();
    }

    if (copied !== sha256) {
      throw conflict('the staged drop changed while it was committed');
    }

    return { name: candidate, path };
  }

  throw conflict(`too many files named like ${name} already`);
};

/**
 * Where a drop is staged.
 *
 * @param {ShareState} state - The share
 * @param {string} dir - Pinned staging directory
 * @param {string} upload - The drop's id
 * @returns {string} The part's path
 */
const partOf = (state, dir, upload) => {
  if (!/^[A-Za-z0-9_-]+$/.test(upload)) {
    throw invalid('not an upload id');
  }
  return state.paths.join(dir, `${upload}.part`);
};

/**
 * Opens a drop's staged part without following a symlink: the existing one,
 * or a new one for the first chunk. One open, then fstat, so nothing can swap
 * the file between the check and the write.
 *
 * @param {string} part - The part's path
 * @param {number} offset - Where the chunk goes
 * @returns {Promise<FileHandle>} The open part, which the caller closes
 */
const openPart = async (part, offset) => {
  try {
    if (process.platform === 'win32') {
      const info = await lstat(part);
      if (!info.isFile() || info.nlink !== 1) {
        throw conflict('the staged drop is not a private regular file');
      }
    }
    const handle = await open(part, PART_FLAGS);

    return handle;
  } catch (error) {
    if (!isNotFound(error)) {
      throw refusedPart(error);
    }

    if (offset > 0) {
      throw conflict('a chunk before this one is missing');
    }
  }

  const handle = await open(
    part,
    PART_FLAGS | constants.O_CREAT | constants.O_EXCL,
    0o600
  );

  return handle;
};

/**
 * A symlink where a part should be is refused like any other non-file.
 *
 * @param {unknown} error - What opening the part threw
 * @returns {unknown} A conflict for a symlink, else the error itself
 */
const refusedPart = error =>
  /** @type {NodeJS.ErrnoException} */ (error).code === 'ELOOP'
    ? conflict('the staged drop is not a regular file')
    : error;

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

  await using stack = new AsyncDisposableStack();
  const dir = await pinDirectory(stack, state.options.stagingDir, true);

  if (params.offset === 0) {
    await pruneParts(state, dir);
  }

  const handle = await openPart(
    partOf(state, dir, params.upload),
    params.offset
  );

  try {
    const staged = await handle.stat();

    if (!staged.isFile()) {
      throw conflict('the staged drop is not a regular file');
    }

    if (staged.size < params.offset) {
      throw conflict('a chunk before this one is missing');
    }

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
 * Opens a staged part without following a symlink and checks its size and
 * sha256. A part whose bytes do not match is removed.
 *
 * @param {string} part - The part's path
 * @param {{ size: number, sha256: string }} expected - The size and sha256
 * it must have
 * @returns {Promise<FileHandle>} The open part, which the caller closes
 */
export const openCheckedPart = async (part, expected) => {
  let source;

  try {
    source = await open(part, constants.O_RDONLY | NOFOLLOW);
  } catch {
    throw conflict('the staged drop is incomplete');
  }

  try {
    const staged = await source.stat();

    if (!staged.isFile() || staged.size !== expected.size) {
      throw conflict('the staged drop is incomplete');
    }

    const sha256 = await sha256Of(source);

    if (sha256 !== expected.sha256) {
      await rm(part, { force: true });

      throw conflict('the staged drop does not match its sha256');
    }

    return source;
  } catch (error) {
    await source.close();

    throw error;
  }
};

/**
 * Checks a staged part's size and sha256 and copies it into the inbox, all
 * through one handle opened without following a symlink, so the file checked
 * is the file copied. The part is read twice, once to check it and once to
 * copy it: checking first keeps a bad drop from touching the inbox or the
 * daily budget, and hashing the copy catches a part changed in between.
 *
 * @param {ShareState} state - The share
 * @param {LandingDrop} drop - The staged part, the inbox root, the wanted
 * name, and the size and sha256 it must have
 * @returns {Promise<{ name: string, path: string }>} Where it landed
 */
const landPart = async (state, drop) => {
  const source = await openCheckedPart(drop.part, drop);

  try {
    const used = await usedBytes(state, drop.root.real);

    if (used + drop.size > state.limits.inboxQuotaBytes) {
      throw conflict(`root ${drop.root.name} is over its quota`);
    }

    if (!drop.spent) {
      spend(state, drop.size);
    }

    const landed = await createOnly(state, {
      source,
      dir: drop.root.real,
      name: drop.name,
      sha256: drop.sha256,
    });

    return landed;
  } finally {
    await source.close();
  }
};

/**
 * Lands a checked drop in its inbox, removes its part and marks the new file
 * as foreign.
 *
 * @param {ShareState} state - The share
 * @param {LandingDrop} drop - The staged part, the inbox root, the wanted
 * name, and the size and sha256 it must have
 * @returns {Promise<Record<string, unknown>>} The name it got, its size,
 * sha256 and whether it was marked as foreign
 */
export const landDrop = async (state, drop) => {
  await using stack = new AsyncDisposableStack();
  const real = await pinDirectory(stack, drop.root.real);
  // One at a time: each counts what the inbox holds, then adds to it.
  const landed = await state.holding.run('land', () =>
    landPart(state, { ...drop, root: { ...drop.root, real } })
  );

  await rm(drop.part, { force: true });

  const marked = await markForeign(state, landed.path);

  return {
    root: drop.root.name,
    name: landed.name,
    size: drop.size,
    sha256: drop.sha256,
    marked,
  };
};

/**
 * Turns a staged drop into a new file in an inbox root after checking its
 * size and sha256, or hands it to `finish` (which holds it for the person on
 * the node). Never overwrites: a clash gets `name (n).ext`. A commit resent
 * for the same drop answers what the first one does, also while that runs: its
 * promise is noted before anything else.
 *
 * @param {ShareState} state - The share
 * @param {{ root: string, upload: string, name: string, size: number, sha256: string }}
 * params - The inbox, the drop's id, its name, size and sha256
 * @param {(state: ShareState, drop: LandingDrop) => Promise<Record<string, unknown>>}
 * [finish] - What becomes of the checked drop
 * @returns {Promise<Record<string, unknown>>} The name it got, its size,
 * sha256 and whether it was marked as foreign or held
 */
export const commitDrop = async (state, params, finish = landDrop) => {
  forgetCommits(state);

  const { upload } = params;
  const known = state.commits.get(upload);

  if (known) {
    return known.result;
  }

  const result = settleDrop(state, params, finish);
  state.commits.set(upload, { at: state.clock.now(), result });

  try {
    return await result;
  } catch (error) {
    state.commits.delete(upload);

    throw error;
  }
};

/**
 * Lands or holds a staged drop, for `commitDrop`.
 *
 * @param {ShareState} state - The share
 * @param {Parameters<typeof commitDrop>[1]} params - The drop
 * @param {typeof landDrop} finish - What becomes of the checked drop
 * @returns {ReturnType<typeof landDrop>} The answer
 */
const settleDrop = async (state, params, finish) => {
  const root = await rootFor(state, params.root, INBOX);
  const name = checkDropName(params.name, state.deny, state.platform);
  await using stack = new AsyncDisposableStack();
  const dir = await pinDirectory(stack, state.options.stagingDir, true);
  const landed = await finish(state, {
    part: partOf(state, dir, params.upload),
    root,
    name,
    size: params.size,
    sha256: params.sha256,
  });

  return landed;
};
