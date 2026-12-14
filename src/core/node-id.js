import { readFile } from "node:fs/promises";

import { isNotFound, writeFileAtomic } from "./fs.js";
import { ID_PREFIX, newId } from "./ids.js";

/**
 * Stable per-home node id, created on first use (daemon start or `vespiary init`).
 * @param {string} path
 * @returns {Promise<string>}
 */
export async function ensureNodeId(path) {
  try {
    const text = await readFile(path, "utf8");
    const existing = text.trim();
    if (/^n_[0-9a-z]+$/.test(existing)) return existing;
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
  const id = newId(ID_PREFIX.node);
  await writeFileAtomic(path, `${id}\n`, { mode: 0o600 });
  return id;
}
