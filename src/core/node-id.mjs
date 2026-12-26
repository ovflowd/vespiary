import { readFile } from 'node:fs/promises';

import { writeFileAtomic } from './atomic-write.mjs';
import { ID_PREFIX } from './constants.mjs';
import { isNotFound } from './file-entry.mjs';
import { newId } from './ids.mjs';

const NODE_ID = /^n_[0-9a-z]+$/;

/**
 * Reads the node id file, if it holds a valid id.
 *
 * @param {string} path - The node id file
 * @returns {Promise<string | undefined>} The id, or undefined when the file is
 * missing or holds something else
 */
const readNodeId = async path => {
  try {
    const text = await readFile(path, 'utf8');
    const existing = text.trim();

    return NODE_ID.test(existing) ? existing : undefined;
  } catch (error) {
    if (isNotFound(error)) {
      return undefined;
    }

    throw error;
  }
};

/**
 * Stable per-home node id, created on first use (daemon start or
 * `vespiary init`).
 *
 * @param {string} path - The node id file
 * @returns {Promise<string>} The node id
 */
export const ensureNodeId = async path => {
  const existing = await readNodeId(path);

  if (existing) {
    return existing;
  }

  const id = newId(ID_PREFIX.node);

  await writeFileAtomic(path, `${id}\n`, { mode: 0o600 });

  return id;
};
