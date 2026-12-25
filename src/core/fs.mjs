import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import {
  access,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';

import {
  DEFAULT_CHUNK_BYTES,
  DEFAULT_TAIL_BYTES,
  MAX_GUNZIP_BYTES,
  TEXT_FILE_MAX_BYTES,
} from './constants.mjs';

/** @import { Stats } from 'node:fs' */
/**
 * @import {
 *   ChunkResult,
 *   OpenedEntry,
 *   ReadLimit,
 *   TailResult,
 * } from './types.d.ts'
 */

const gunzipAsync = promisify(gunzip);

const NO_FOLLOW_FLAGS =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const GONE = new Set(['ENOENT', 'ENOTDIR', 'ELOOP']);
const NEWLINE = 0x0a;

/**
 * Whether an error says the path does not exist.
 *
 * @param {unknown} error - The thrown value
 * @returns {boolean} True for ENOENT
 */
export const isNotFound = error =>
  /** @type {NodeJS.ErrnoException} */ (error)?.code === 'ENOENT';

/**
 * Fsyncs a directory so a rename in it survives a power cut.
 *
 * @param {string} dir - The directory
 * @returns {Promise<void>}
 */
export const syncDir = async dir => {
  try {
    await using handle = await open(dir, 'r');

    await handle.sync();
  } catch {
    // Some filesystems (and Windows) refuse fsync on directories; the rename
    // itself is still atomic.
  }
};

/**
 * Writes to a sibling temp file, fsyncs it, renames it over the target, then
 * fsyncs the directory so the rename survives a power cut.
 *
 * @param {string} path - The file to write
 * @param {string | Uint8Array} data - The new contents
 * @param {{ mode?: number }} [options] - The file mode, 0600 by default
 * @returns {Promise<void>}
 */
export const writeFileAtomic = async (path, data, options = {}) => {
  const dir = dirname(path);

  await mkdir(dir, { recursive: true, mode: 0o700 });

  const suffix = randomBytes(6).toString('hex');
  const tmp = join(dir, `.${basename(path)}.${suffix}.tmp`);

  {
    await using cleanup = new AsyncDisposableStack();

    cleanup.defer(() => rm(tmp, { force: true }));

    {
      await using handle = await open(tmp, 'wx', options.mode ?? 0o600);

      await handle.writeFile(data);
      await handle.sync();
    }

    await rename(tmp, path);

    cleanup.move();
  }

  await syncDir(dir);
};

/**
 * Writes a value as pretty-printed JSON, atomically.
 *
 * @param {string} path - The file to write
 * @param {unknown} value - The value to serialize
 * @param {{ mode?: number }} [options] - The file mode, 0600 by default
 * @returns {Promise<void>}
 */
export const writeJsonAtomic = async (path, value, options) => {
  await writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`, options);
};

/**
 * Parsed JSON of a file the daemon wrote itself, or `fallback` when it is
 * missing. `T` comes from the type the caller declares for the result.
 *
 * @template T
 * @template F
 * @param {string} path - The file to read
 * @param {F} fallback - The value for a missing file
 * @returns {Promise<T | F>} The parsed contents, or the fallback
 */
export const readJson = async (path, fallback) => {
  let text;

  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (isNotFound(error)) {
      return fallback;
    }

    throw error;
  }

  return JSON.parse(text);
};

/**
 * Whether a path exists (following symlinks).
 *
 * @param {string} path - The path to check
 * @returns {Promise<boolean>} True when it exists
 */
export const pathExists = async path => {
  try {
    await stat(path);

    return true;
  } catch (error) {
    if (isNotFound(error)) {
      return false;
    }

    throw error;
  }
};

/**
 * Whether a path exists and this process can use it as asked. Any failure,
 * a permission error included, counts as no.
 *
 * @param {string} path - The path
 * @param {number} [mode] - The access to check, `F_OK` for existence
 * @returns {Promise<boolean>} True when it can
 */
export const isAccessible = async (path, mode = constants.F_OK) => {
  try {
    await access(path, mode);

    return true;
  } catch {
    return false;
  }
};

/**
 * A file's text, or null when it cannot be read. Follows links, unlike
 * `readTextFile`: files under /etc, /sys and /proc often are ones.
 *
 * @param {string} path - The file
 * @returns {Promise<string | null>} The text
 */
export const readFileOrNull = async path => {
  try {
    const text = await readFile(path, 'utf8');

    return text;
  } catch {
    return null;
  }
};

/**
 * The `lstat` of a path, or null when it cannot be read.
 *
 * @param {string} path - Any path
 * @returns {Promise<Stats | null>} Its stats
 */
export const lstatOrNull = async path => {
  try {
    const info = await lstat(path);

    return info;
  } catch {
    return null;
  }
};

/**
 * The gid that owns a path (following links), or null when it is missing.
 *
 * @param {string} path - The path
 * @returns {Promise<number | null>} The gid
 */
export const gidOrNull = async path => {
  try {
    const info = await stat(path);

    return info.gid;
  } catch {
    return null;
  }
};

/**
 * Leaves a split UTF-8 character for the next poll.
 * @param {Buffer} bytes - Read window
 * @returns {Buffer} Decodable prefix
 */
const utf8Prefix = bytes => {
  for (let n = 1; n <= Math.min(3, bytes.length); n++) {
    const byte = bytes[bytes.length - n];
    if (byte < 128) {
      break;
    }
    if (byte >= 192) {
      const width = 2 + Number(byte >= 224) + Number(byte >= 240);
      if (width > n) {
        return bytes.subarray(0, -n);
      }
      break;
    }
  }
  return bytes;
};

/**
 * The last lines of the end of a file.
 *
 * @param {Buffer} buffer - The end of a file
 * @param {boolean} cut - Whether the buffer starts inside a line, which is
 * then dropped
 * @param {number} lines - How many lines to keep; 0 keeps everything
 * @param {boolean} [follow] - Preserve record boundaries for the next poll
 * @returns {string} The lines
 */
const lastLines = (buffer, cut, lines, follow = false) => {
  const decoded = buffer.toString('utf8');
  const text = cut ? decoded.slice(decoded.indexOf('\n') + 1) : decoded;

  if (follow) {
    if (lines <= 0) {
      return text;
    }
    const parts = text.split('\n');
    return parts.slice(-lines - Number(text.endsWith('\n'))).join('\n');
  }
  if (lines <= 0) {
    return text;
  }

  const all = (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n');
  const kept = all.slice(-lines).join('\n');

  return kept ? `${kept}\n` : kept;
};

/**
 * Whether a window starting at `start` begins inside a line.
 *
 * @param {import('node:fs/promises').FileHandle} handle - The open file
 * @param {number} start - The window's byte offset
 * @returns {Promise<boolean>} True unless a line starts there
 */
const startsInsideLine = async (handle, start) => {
  if (start === 0) {
    return false;
  }
  const previous = Buffer.alloc(1);
  await handle.read(previous, 0, 1, start - 1);
  return previous[0] !== NEWLINE;
};

/**
 * Opens a regular file or directory without following a symlink, or returns
 * null when the path is missing, a symlink or something else (a FIFO would
 * block the reader forever). For paths an agent can write: job directories,
 * worktrees, shared repositories.
 *
 * @param {string} path - The path to open
 * @param {'file' | 'directory'} kind - What the path must be
 * @returns {Promise<OpenedEntry | null>} The open handle and its stat, which
 * the caller closes, or null
 */
export const openNoFollow = async (path, kind) => {
  await using stack = new AsyncDisposableStack();
  let handle;

  try {
    const opened = await open(path, NO_FOLLOW_FLAGS);

    handle = stack.use(opened);
  } catch (error) {
    if (GONE.has(/** @type {NodeJS.ErrnoException} */ (error).code ?? '')) {
      return null;
    }

    throw error;
  }

  const info = await handle.stat();
  const wanted = kind === 'file' ? info.isFile() : info.isDirectory();

  if (!wanted) {
    return null;
  }

  stack.move();

  return { handle, size: info.size, uid: info.uid, mode: info.mode };
};

/**
 * Contents of a regular file, or null when it is missing or not a regular
 * file. For files an agent can write, like `openNoFollow`.
 *
 * @param {string} path - The file to read
 * @param {ReadLimit} [options] - The most bytes read from its start
 * @returns {Promise<string | null>} The text, cut at `maxBytes`
 */
export const readTextFile = async (path, options = {}) => {
  const opened = await openNoFollow(path, 'file');

  if (!opened) {
    return null;
  }

  await using handle = opened.handle;

  const length = Math.min(opened.size, options.maxBytes ?? TEXT_FILE_MAX_BYTES);
  const buffer = Buffer.alloc(length);

  await handle.read(buffer, 0, length, 0);

  return buffer.toString('utf8');
};

/**
 * Parsed JSON of a regular file an agent can write: the type the caller
 * names is a shape to check, not a promise.
 *
 * @template T
 * @param {string} path - The file to read
 * @param {ReadLimit} [options] - The most bytes read from its start
 * @returns {Promise<T | null>} The value, or null when the file is missing,
 * longer than that, not a regular file or not valid JSON
 */
export const readJsonFile = async (path, options) => {
  const text = await readTextFile(path, options);

  if (text === null) {
    return null;
  }

  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/**
 * Pages use exact bytes so stitching preserves blank lines, an unfinished
 * last line, and UTF-8 characters split across the read boundary.
 * @param {Buffer} buffer - Bounded suffix up to the cursor
 * @param {number} end - Exclusive byte offset
 * @param {number} lines - Maximum lines
 * @returns {TailResult} Text and exclusive cursor for the previous read
 */
const tailPage = (buffer, end, lines) => {
  let start = 0;
  if (lines) {
    let left = lines;
    for (let i = buffer.length - 2; i >= 0; i--) {
      if (buffer[i] === 10 && --left === 0) {
        start = i + 1;
        break;
      }
    }
  }
  while (start < Math.min(buffer.length, 3) && (buffer[start] & 192) === 128) {
    start++;
  }
  return {
    text: buffer.toString('utf8', start),
    size: end,
    next: start === buffer.length ? 0 : end - buffer.length + start,
  };
};

/**
 * Last lines of a regular file, reading at most `maxBytes` from its end. A
 * missing file, a symlink or anything but a regular file reads as empty.
 *
 * @param {string} path - The file to read
 * @param {number} lines - How many lines to return; 0 returns everything read
 * @param {ReadLimit & {follow?:boolean}} [options] - Read cap and stream mode
 * @returns {Promise<TailResult>} The text and the file's size
 */
export const readTail = async (path, lines, options = {}) => {
  const opened = await openNoFollow(path, 'file');

  if (!opened) {
    return { text: '', size: 0 };
  }

  await using handle = opened.handle;

  const end = Math.min(opened.size, options.before ?? opened.size);
  const length = Math.min(end, options.maxBytes ?? DEFAULT_TAIL_BYTES);
  const buffer = Buffer.alloc(length);

  const { bytesRead } = await handle.read(buffer, 0, length, end - length);
  const page = buffer.subarray(0, bytesRead);
  if (options.before !== undefined) {
    const bytes = options.follow ? utf8Prefix(page) : page;
    return tailPage(bytes, end - length + bytes.length, lines);
  }

  const start = end - length;
  const prefix = options.follow ? utf8Prefix(page) : page;
  const cut = await startsInsideLine(handle, start);
  return {
    text: lastLines(prefix, cut, lines, options.follow),
    size: start + prefix.length,
  };
};

/**
 * Reads a whole gzip file that is not a symlink.
 *
 * @param {string} path - The `.gz` file
 * @returns {Promise<Buffer | null>} The decompressed bytes, or null when
 * there is no such regular file
 */
const readGzipped = async path => {
  const opened = await openNoFollow(path, 'file');

  if (!opened) {
    return null;
  }

  let compressed;

  {
    await using handle = opened.handle;

    compressed = await handle.readFile();
  }

  return gunzipAsync(compressed, { maxOutputLength: MAX_GUNZIP_BYTES });
};

/**
 * Like `readTail`, but falls back to `<path>.gz` (written by the janitor for
 * idle logs) when the file is gone.
 *
 * @param {string} path - The file to read
 * @param {number} lines - How many lines to return; 0 returns everything read
 * @param {ReadLimit & {follow?:boolean}} [options] - Read cap and stream mode
 * @returns {Promise<TailResult>} The text and the (decompressed) size
 */
export const readTailOrGzipped = async (path, lines, options = {}) => {
  const plain = await readTail(path, lines, options);

  if (plain.size > 0) {
    return plain;
  }

  const exists = await pathExists(path);

  if (exists) {
    return plain;
  }

  const buffer = await readGzipped(`${path}.gz`);

  if (!buffer) {
    return plain;
  }

  const maxBytes = options.maxBytes ?? DEFAULT_TAIL_BYTES;
  if (options.before !== undefined) {
    const end = Math.min(options.before, buffer.length);
    return tailPage(
      buffer.subarray(Math.max(0, end - maxBytes), end),
      end,
      lines
    );
  }
  const start = Math.max(0, buffer.length - maxBytes);
  const cut = start > 0 && buffer[start - 1] !== NEWLINE;

  return {
    text: lastLines(buffer.subarray(start), cut, lines, options.follow),
    size: buffer.length,
  };
};

/**
 * Cuts a chunk back to its last complete line.
 *
 * @param {Buffer} buffer - The bytes read
 * @param {{ start: number, maxBytes: number }} window - Where the bytes start
 * in the file, and the read cap
 * @returns {ChunkResult} The complete lines and the offset after them
 */
const completeLines = (buffer, { start, maxBytes }) => {
  const lastNewline = buffer.lastIndexOf(NEWLINE);

  if (lastNewline !== -1) {
    return {
      text: buffer.subarray(0, lastNewline + 1).toString('utf8'),
      offset: start + lastNewline + 1,
    };
  }

  // A line longer than the cap would never complete: hand it out as is.
  const prefix = utf8Prefix(buffer);
  return buffer.length === maxBytes
    ? { text: prefix.toString('utf8'), offset: start + prefix.length }
    : { text: '', offset: start };
};

/**
 * Bytes appended to a file since `offset` (capped at `maxBytes`), cut back to
 * the last complete line. A file that shrank is read from its start.
 *
 * @param {string} path - The file to read
 * @param {number} offset - Where the previous read stopped
 * @param {ReadLimit & {final?:boolean}} [options] - Flush partial lines at EOF
 * @returns {Promise<ChunkResult>} The new lines and the offset to resume from
 */
export const readFrom = async (path, offset, options = {}) => {
  const maxBytes = options.maxBytes ?? DEFAULT_CHUNK_BYTES;
  const opened = await openNoFollow(path, 'file');

  if (!opened) {
    return { text: '', offset };
  }

  await using handle = opened.handle;

  const start = opened.size < offset ? 0 : offset;
  const length = Math.min(opened.size - start, Math.max(4, maxBytes));

  if (length <= 0 || maxBytes <= 0) {
    return { text: '', offset: start };
  }

  const buffer = Buffer.alloc(length);

  const { bytesRead } = await handle.read(buffer, 0, length, start);
  let bytes = buffer.subarray(0, Math.min(bytesRead, maxBytes));
  // A tiny cap may split the very first character. Return just that
  // character once it is available, leaving any later bytes for the next poll.
  if (bytesRead > maxBytes && !utf8Prefix(bytes).length) {
    for (let end = maxBytes + 1; end <= bytesRead; end++) {
      const prefix = utf8Prefix(buffer.subarray(0, end));
      if (prefix.length) {
        return { text: prefix.toString('utf8'), offset: start + end };
      }
    }
    // At EOF flush the entire truncated character as one replacement.
    bytes = buffer.subarray(0, bytesRead);
  }
  if (options.final && start + bytes.length === opened.size) {
    return { text: bytes.toString('utf8'), offset: opened.size };
  }
  return completeLines(bytes, { start, maxBytes });
};
