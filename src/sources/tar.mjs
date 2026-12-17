import { mkdir, open } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { invalid } from '#core/errors.mjs';

import { pathProblem } from './names.mjs';

/** @import { FileHandle } from 'node:fs/promises' */
/** @import { ExtractLimits, ExtractReport } from './types.d.ts' */

const BLOCK = 512;
const COPY_CHUNK = 1024 * 1024;

/** Entry types: regular files, folders, and the headers that name the next. */
const FILE_TYPES = new Set(['0', '\0', '7']);
const DIR_TYPE = '5';
const GNU_LONG_NAME = 'L';
const PAX_TYPES = new Set(['x', 'g']);

/**
 * A NUL-terminated string field of a header.
 *
 * @param {Buffer} header - The header block
 * @param {number} offset - Where the field starts
 * @param {number} length - Its length
 * @returns {string} The field's text
 */
const field = (header, offset, length) => {
  const raw = header.subarray(offset, offset + length);
  const end = raw.indexOf(0);

  return raw.subarray(0, end === -1 ? length : end).toString('utf8');
};

/**
 * An octal number field, or a base-256 one (GNU, for sizes over 8 GiB).
 *
 * @param {Buffer} header - The header block
 * @param {number} offset - Where the field starts
 * @param {number} length - Its length
 * @returns {number} The number
 */
const numeric = (header, offset, length) => {
  if ((header[offset] ?? 0) & 0x80) {
    let value = 0;

    for (let i = offset + 1; i < offset + length; i++) {
      value = value * 256 + (header[i] ?? 0);
    }

    return value;
  }

  const text = field(header, offset, length).trim();

  return text ? Number.parseInt(text, 8) : 0;
};

/**
 * Whether a header's checksum matches: a corrupt stream stops here rather
 * than producing garbage names.
 *
 * @param {Buffer} header - The header block
 * @returns {boolean} True when it matches
 */
const checksumOk = header => {
  const stored = numeric(header, 148, 8);
  let sum = 0;

  for (let i = 0; i < BLOCK; i++) {
    sum += i >= 148 && i < 156 ? 0x20 : (header[i] ?? 0);
  }

  return sum === stored;
};

/**
 * The `path` record of a pax extended header, if any.
 *
 * @param {Buffer} data - The header's data
 * @returns {string | null} The path
 */
const paxPath = data => {
  const text = data.toString('utf8');
  const match = /(?:^|\n)\d+ path=([^\n]*)\n/u.exec(text);

  return match?.[1] ?? null;
};

/**
 * Reads exactly `length` bytes at `position`.
 *
 * @param {FileHandle} handle - The tar file
 * @param {number} position - Where to read
 * @param {number} length - How much
 * @returns {Promise<Buffer>} The bytes (shorter at the end of the file)
 */
const readAt = async (handle, position, length) => {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);

  return buffer.subarray(0, bytesRead);
};

/**
 * The entry's name as a relative path: a leading `./` dropped, a trailing
 * `/` of a folder dropped.
 *
 * @param {string} name - The name in the archive
 * @returns {string} The relative path, or '' for the root itself
 */
const relativeName = name =>
  name
    .replace(/^(?:\.\/)+/u, '')
    .replace(/\/+$/u, '')
    .replace(/^\.$/u, '');

/**
 * The path an entry is written to, checked to stay inside the destination.
 *
 * @param {string} dest - The destination folder
 * @param {string} path - The entry's relative path
 * @returns {string} The absolute path
 */
const target = (dest, path) => {
  const full = resolve(dest, path);
  const rel = relative(dest, full);

  if (
    rel === '' ||
    rel === '..' ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel)
  ) {
    throw invalid(`archive entry ${JSON.stringify(path)} leaves its folder`);
  }

  return full;
};

/**
 * Copies `size` bytes of the archive into a new file.
 *
 * @param {FileHandle} handle - The tar file
 * @param {number} position - Where the data starts
 * @param {{ size: number, path: string, mode: number }} file - Its size,
 * where it goes and its mode
 * @returns {Promise<void>}
 */
const copyOut = async (handle, position, { size, path, mode }) => {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  // `wx`: an entry never replaces a file an earlier one wrote.
  const out = await open(path, 'wx', mode);

  try {
    let done = 0;

    while (done < size) {
      const chunk = await readAt(
        handle,
        position + done,
        Math.min(COPY_CHUNK, size - done)
      );

      if (chunk.length === 0) {
        throw invalid('archive ends inside a file');
      }

      await out.write(chunk);
      done += chunk.length;
    }
  } finally {
    await out.close();
  }
};

/**
 * Counts an entry against the limits, throwing past one.
 *
 * @param {ExtractReport} report - The running totals
 * @param {number} size - The entry's size
 * @param {ExtractLimits} limits - The limits
 * @returns {void}
 */
const count = (report, size, limits) => {
  report.files += 1;
  report.bytes += size;

  if (report.files > limits.maxFiles) {
    throw invalid(`more than ${limits.maxFiles} files`);
  }

  if (report.bytes > limits.maxBytes) {
    throw invalid(`more than ${limits.maxBytes} bytes`);
  }
};

/**
 * Decides what happens to one entry: folders are created here, unsafe names
 * and anything not a regular file are listed as skipped.
 *
 * @param {ExtractReport} report - The running report
 * @param {{ root: string, path: string, type: string }} entry - The
 * destination, the entry's relative path and its type
 * @returns {Promise<boolean>} True when the entry is a file to write
 */
const admit = async (report, { root, path, type }) => {
  if (path === '') {
    return false;
  }

  const problem = pathProblem(path);

  if (problem) {
    report.skipped.push({ path, reason: problem });

    return false;
  }

  if (type === DIR_TYPE) {
    await mkdir(target(root, path), { recursive: true, mode: 0o700 });

    return false;
  }

  if (!FILE_TYPES.has(type)) {
    report.skipped.push({ path, reason: 'not a regular file' });

    return false;
  }

  return true;
};

/**
 * An entry's path below `prefix`: '' for the prefix itself, null for an entry
 * outside it. Samba compares names without case, so the prefix does too.
 *
 * @param {string} path - The entry's relative path
 * @param {string} prefix - The folder entries are named under, '' for none
 * @returns {string | null} The path below the prefix
 */
const belowPrefix = (path, prefix) => {
  if (!prefix) {
    return path;
  }

  const head = path.slice(0, prefix.length).toLowerCase();

  if (head !== prefix.toLowerCase()) {
    return null;
  }

  if (path.length === prefix.length) {
    return '';
  }

  return path[prefix.length] === '/' ? path.slice(prefix.length + 1) : null;
};

/**
 * An entry's relative path below the prefix, or null for one outside it,
 * which is listed as skipped (the archive's root itself is not).
 *
 * @param {Buffer} header - The entry's header
 * @param {{ nextName: string | null, prefix: string, report: ExtractReport }}
 * state - A long name an earlier header gave, the prefix, and the report
 * @returns {string | null} The path, '' for the prefix itself
 */
const entryPath = (header, { nextName, prefix, report }) => {
  const ustarPrefix = field(header, 345, 155);
  const plain = field(header, 0, 100);
  const named = relativeName(
    nextName ?? (ustarPrefix ? `${ustarPrefix}/${plain}` : plain)
  );
  const path = belowPrefix(named, prefix);

  if (path === null && named !== '') {
    report.skipped.push({ path: named, reason: 'outside the root' });
  }

  return path;
};

/**
 * Extracts regular files and folders of a tar archive into a fresh folder.
 * Links, devices and unsafe names are not written: they are listed as
 * skipped. Remote content is untrusted, so every path is checked and resolved
 * to stay inside `dest`, and no entry may overwrite another.
 *
 * @param {string} file - The tar file
 * @param {string} dest - An empty destination folder
 * @param {ExtractLimits} limits - Size and file count limits
 * @param {{ prefix?: string }} [options] - A folder every entry is named
 * under, stripped from the paths (smbclient names entries from the share's
 * top, whatever folder `-D` chose); entries outside it are skipped
 * @returns {Promise<ExtractReport>} What was written and what was skipped
 */
export const extractTar = async (file, dest, limits, options = {}) => {
  const prefix = options.prefix ?? '';
  const root = resolve(dest);
  /** @type {ExtractReport} */
  const report = { files: 0, bytes: 0, skipped: [] };
  const handle = await open(file, 'r');

  try {
    let position = 0;
    /** @type {string | null} */
    let nextName = null;

    for (;;) {
      const header = await readAt(handle, position, BLOCK);

      if (header.length < BLOCK || header.every(byte => byte === 0)) {
        break;
      }

      if (!checksumOk(header)) {
        throw invalid('archive header checksum mismatch');
      }

      const type = String.fromCharCode(header[156] ?? 0);
      const size = numeric(header, 124, 12);
      const dataAt = position + BLOCK;
      position = dataAt + Math.ceil(size / BLOCK) * BLOCK;

      if (type === GNU_LONG_NAME || PAX_TYPES.has(type)) {
        const data = await readAt(handle, dataAt, Math.min(size, 65_536));
        nextName =
          type === GNU_LONG_NAME
            ? data.toString('utf8').replace(/\0.*$/su, '')
            : (paxPath(data) ?? nextName);
        continue;
      }

      const path = entryPath(header, { nextName, prefix, report });
      nextName = null;

      if (path === null) {
        continue;
      }

      const writable = await admit(report, { root, path, type });

      if (!writable) {
        continue;
      }

      count(report, size, limits);
      // Only the owner's execute bit matters: git keeps it, and a write back
      // gives the file its mode again.
      const executable = (numeric(header, 100, 8) & 0o100) !== 0;
      await copyOut(handle, dataAt, {
        size,
        path: target(root, path),
        mode: executable ? 0o700 : 0o600,
      });
    }
  } finally {
    await handle.close();
  }

  return report;
};

/**
 * Joins a folder and a relative `/` path for the local file system.
 *
 * @param {string} dir - The folder
 * @param {string} path - The relative path
 * @returns {string} The local path
 */
export const localPath = (dir, path) => join(dir, ...path.split('/'));
