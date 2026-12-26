import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';

import { DEFAULT_TAIL_BYTES, MAX_GUNZIP_BYTES } from './constants.mjs';
import { openNoFollow, pathExists } from './file-entry.mjs';
import { NEWLINE, utf8Prefix } from './file-follow.mjs';

/** @import { FileHandle } from 'node:fs/promises' */
/** @import { ReadLimit, TailResult } from './types.d.ts' */

const gunzipAsync = promisify(gunzip);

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
 * @param {FileHandle} handle - The open file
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
