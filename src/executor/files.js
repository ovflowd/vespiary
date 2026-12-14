import { readdir } from "node:fs/promises";
import { join } from "node:path";

import { openNoFollow } from "../core/fs.js";

/**
 * Job directories, worktrees and shared repositories can be written by the agent, which may plant a symlink to a
 * file only the daemon can read (master.key) or a FIFO that blocks the reader forever. The daemon reads and changes
 * them only through these helpers and the readers in core/fs.js: never through a symlink, never anything but a regular
 * file or directory.
 */

/**
 * Contents of a regular file, or null when it is missing or not a regular file.
 * @param {string} path
 * @param {{ maxBytes?: number }} [options]
 * @returns {Promise<string | null>}
 */
export async function readTextFile(path, options = {}) {
  const opened = await openNoFollow(path, "file");
  if (!opened) return null;
  try {
    const length = Math.min(opened.size, options.maxBytes ?? 16 * 1024 * 1024);
    const buffer = Buffer.alloc(length);
    await opened.handle.read(buffer, 0, length, 0);
    return buffer.toString("utf8");
  } finally {
    await opened.handle.close();
  }
}

/**
 * Parsed JSON of a regular file, or null when it is missing, not a regular file, or not valid JSON. Agents can write
 * these files: the type the caller names is a shape to check, not a promise.
 * @template T
 * @param {string} path
 * @returns {Promise<T | null>}
 */
export async function readJsonFile(path) {
  const text = await readTextFile(path);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Changes the mode of a file or directory this process owns, without following a symlink.
 * @param {string} path
 * @param {number} mode
 * @returns {Promise<boolean>} false when the path is missing, a symlink, or owned by someone else
 */
export async function chmodNoFollow(path, mode) {
  let opened = await openNoFollow(path, "directory");
  if (!opened) opened = await openNoFollow(path, "file");
  if (!opened) return false;
  try {
    if (typeof process.getuid === "function" && opened.uid !== process.getuid()) return false;
    await opened.handle.chmod(mode);
    return true;
  } finally {
    await opened.handle.close();
  }
}

/**
 * Opens a tree this process created to its group: directories get group rwx and setgid (new entries keep the group),
 * files get the group the same read/write access their owner has. Entries owned by someone else and symlinks are left
 * alone. Only for a tree nobody else could write until now: directories are listed by path.
 * @param {string} root
 */
export async function shareTree(root) {
  const owner = typeof process.getuid === "function" ? process.getuid() : null;
  const stack = [root];
  while (stack.length > 0) {
    const dir = /** @type {string} */ (stack.pop());
    const opened = await openNoFollow(dir, "directory");
    if (!opened) continue;
    try {
      if (opened.uid === owner) await opened.handle.chmod((opened.mode & 0o7777) | 0o2070);
    } finally {
      await opened.handle.close();
    }
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(path);
        continue;
      }
      if (!entry.isFile()) continue;
      const file = await openNoFollow(path, "file");
      if (!file) continue;
      try {
        if (file.uid === owner) await file.handle.chmod((file.mode & 0o7777) | ((file.mode & 0o600) >> 3));
      } finally {
        await file.handle.close();
      }
    }
  }
}
