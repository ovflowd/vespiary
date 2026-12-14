import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";

const gunzipAsync = promisify(gunzip);

const NO_FOLLOW_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const GONE = new Set(["ENOENT", "ENOTDIR", "ELOOP"]);

/**
 * Write to a sibling temp file, fsync it, rename over the target, then fsync the directory so the rename survives a
 * power cut.
 * @param {string} path
 * @param {string | Uint8Array} data
 * @param {{ mode?: number }} [options]
 */
export async function writeFileAtomic(path, data, options = {}) {
  const mode = options.mode ?? 0o600;
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`);
  const handle = await open(tmp, "wx", mode);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(tmp, path);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
  await syncDir(dir);
}

/** @param {string} dir */
async function syncDir(dir) {
  let handle;
  try {
    handle = await open(dir, "r");
    await handle.sync();
  } catch {
    // Some filesystems (and Windows) refuse fsync on directories; the rename itself is still atomic.
  } finally {
    await handle?.close();
  }
}

/**
 * @param {string} path
 * @param {unknown} value
 * @param {{ mode?: number }} [options]
 */
export async function writeJsonAtomic(path, value, options) {
  await writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`, options);
}

/**
 * Parsed JSON of a file the daemon wrote itself, or `fallback` when it is missing. `T` comes from the type the caller
 * declares for the result.
 * @template T
 * @template F
 * @param {string} path
 * @param {F} fallback
 * @returns {Promise<T | F>}
 */
export async function readJson(path, fallback) {
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (isNotFound(error)) return fallback;
    throw error;
  }
  return JSON.parse(text);
}

/** @param {string} path */
export async function pathExists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

/** @param {unknown} error */
export function isNotFound(error) {
  return /** @type {NodeJS.ErrnoException} */ (error)?.code === "ENOENT";
}

/**
 * @param {Buffer} buffer   the end of a file
 * @param {number} size     the whole file's size; when larger, the buffer's first (partial) line is dropped
 * @param {number} lines    0 = everything
 */
function lastLines(buffer, size, lines) {
  let text = buffer.toString("utf8");
  if (buffer.length < size) text = text.slice(text.indexOf("\n") + 1);
  if (lines > 0) {
    const all = text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
    text = all.slice(-lines).join("\n");
    if (text) text += "\n";
  }
  return text;
}

/**
 * Opens a regular file or directory without following a symlink, or returns null when the path is missing, a symlink
 * or something else (a FIFO would block the reader forever). For paths an agent can write: job directories,
 * worktrees, shared repositories.
 * @param {string} path
 * @param {'file' | 'directory'} kind
 */
export async function openNoFollow(path, kind) {
  let handle;
  try {
    handle = await open(path, NO_FOLLOW_FLAGS);
  } catch (error) {
    if (GONE.has(/** @type {NodeJS.ErrnoException} */ (error).code ?? "")) return null;
    throw error;
  }
  const info = await handle.stat();
  const wanted = kind === "file" ? info.isFile() : info.isDirectory();
  if (wanted) return { handle, size: info.size, uid: info.uid, mode: info.mode };
  await handle.close();
  return null;
}

/**
 * Last `lines` lines of a regular file, reading at most `maxBytes` from its end. A missing file, a symlink or anything
 * but a regular file reads as empty.
 * @param {string} path
 * @param {number} lines
 * @param {{ maxBytes?: number }} [options]
 * @returns {Promise<{ text: string, size: number }>}
 */
export async function readTail(path, lines, options = {}) {
  const opened = await openNoFollow(path, "file");
  if (!opened) return { text: "", size: 0 };
  try {
    const length = Math.min(opened.size, options.maxBytes ?? 4 * 1024 * 1024);
    const buffer = Buffer.alloc(length);
    await opened.handle.read(buffer, 0, length, opened.size - length);
    return { text: lastLines(buffer, opened.size, lines), size: opened.size };
  } finally {
    await opened.handle.close();
  }
}

/**
 * Like `readTail`, but falls back to `<path>.gz` (written by the janitor for idle logs) when the file is gone.
 * @param {string} path
 * @param {number} lines
 * @param {{ maxBytes?: number }} [options]
 * @returns {Promise<{ text: string, size: number }>}
 */
export async function readTailOrGzipped(path, lines, options = {}) {
  const plain = await readTail(path, lines, options);
  if (plain.size > 0) return plain;
  const exists = await pathExists(path);
  if (exists) return plain;
  const opened = await openNoFollow(`${path}.gz`, "file");
  if (!opened) return plain;
  let compressed;
  try {
    compressed = await opened.handle.readFile();
  } finally {
    await opened.handle.close();
  }
  const maxBytes = options.maxBytes ?? 4 * 1024 * 1024;
  const buffer = await gunzipAsync(compressed, { maxOutputLength: 256 * 1024 * 1024 });
  const tail = buffer.subarray(Math.max(0, buffer.length - maxBytes));
  return { text: lastLines(tail, buffer.length, lines), size: buffer.length };
}

/**
 * Bytes appended to a file since `offset` (capped at `maxBytes`), cut back to the last complete line.
 * @param {string} path
 * @param {number} offset
 * @param {{ maxBytes?: number }} [options]
 * @returns {Promise<{ text: string, offset: number }>}
 */
export async function readFrom(path, offset, options = {}) {
  const maxBytes = options.maxBytes ?? 1024 * 1024;
  const opened = await openNoFollow(path, "file");
  if (!opened) return { text: "", offset };
  try {
    const { size } = opened;
    const start = size < offset ? 0 : offset;
    const length = Math.min(size - start, maxBytes);
    if (length <= 0) return { text: "", offset: start };
    const buffer = Buffer.alloc(length);
    await opened.handle.read(buffer, 0, length, start);
    const lastNewline = buffer.lastIndexOf(0x0a);
    if (lastNewline === -1) {
      return length === maxBytes
        ? { text: buffer.toString("utf8"), offset: start + length }
        : { text: "", offset: start };
    }
    return { text: buffer.subarray(0, lastNewline + 1).toString("utf8"), offset: start + lastNewline + 1 };
  } finally {
    await opened.handle.close();
  }
}
