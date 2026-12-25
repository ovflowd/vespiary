import { DEFAULT_CHUNK_BYTES } from './constants.mjs';
import { openNoFollow } from './file-entry.mjs';

/** @import { ChunkResult, ReadLimit } from './types.d.ts' */

export const NEWLINE = 0x0a;

/**
 * Leaves a split UTF-8 character for the next poll.
 * @param {Buffer} bytes - Read window
 * @returns {Buffer} Decodable prefix
 */
export const utf8Prefix = bytes => {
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
