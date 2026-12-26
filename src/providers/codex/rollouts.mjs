import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { readTail } from '#core/file-tail.mjs';

import { CODEX_SESSIONS_DIR, CODEX_WINDOW_SCAN } from '../constants.mjs';
import { rolloutLineWindows } from './usage-windows.mjs';

/** @import { ObservedWindow } from '../types.d.ts' */

/**
 * The entries of a directory, newest name first; empty when it is missing or
 * unreadable (a job's account home may be closed to the daemon).
 *
 * @param {string} dir - The directory
 * @returns {Promise<string[]>} The names
 */
const namesNewestFirst = async dir => {
  try {
    const names = await readdir(dir);

    return names.toSorted().toReversed();
  } catch {
    return [];
  }
};

/**
 * The newest day folders of Codex's `sessions/YYYY/MM/DD` tree.
 *
 * @param {string} root - The sessions folder
 * @param {number} limit - How many days to return
 * @returns {Promise<string[]>} Their paths, newest first
 */
const newestDays = async (root, limit) => {
  /** @type {string[]} */
  let level = [root];
  for (let depth = 0; depth < 3; depth += 1) {
    /** @type {string[]} */
    const next = [];
    for (const dir of level) {
      const names = await namesNewestFirst(dir);
      next.push(...names.map(name => join(dir, name)));
      if (next.length >= limit) {
        break;
      }
    }

    level = next;
  }

  return level.slice(0, limit);
};

/**
 * The session log written to last among the newest days.
 *
 * @param {string} root - The sessions folder
 * @returns {Promise<{ path: string, mtime: number } | null>} The file and when
 * it changed, or null when there is none
 */
const newestRollout = async root => {
  const days = await newestDays(root, CODEX_WINDOW_SCAN.days);
  /** @type {{ path: string, mtime: number } | null} */
  let newest = null;
  for (const day of days) {
    const names = await namesNewestFirst(day);
    for (const name of names
      .filter(file => file.startsWith('rollout-') && file.endsWith('.jsonl'))
      .slice(0, CODEX_WINDOW_SCAN.files)) {
      const path = join(day, name);
      try {
        const info = await stat(path);
        if (!newest || info.mtimeMs > newest.mtime) {
          newest = { path, mtime: info.mtimeMs };
        }
      } catch {
        // Removed since it was listed.
      }
    }
  }

  return newest;
};

/**
 * The newest usage windows Codex wrote to its session logs under a CODEX_HOME
 * (`sessions/YYYY/MM/DD/rollout-*.jsonl`, the `rate_limits` of its last
 * `token_count` event). Only the end of the most recently written log is read.
 *
 * @param {string} codexHome - The CODEX_HOME
 * @returns {Promise<ObservedWindow[]>} The windows, empty when there are none
 */
export const readCodexWindows = async codexHome => {
  const newest = await newestRollout(join(codexHome, CODEX_SESSIONS_DIR));
  if (!newest) {
    return [];
  }

  const { text } = await readTail(newest.path, 0, {
    maxBytes: CODEX_WINDOW_SCAN.bytes,
  });
  const lines = text.split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const windows = rolloutLineWindows(lines[index] ?? '', newest.mtime);
    if (windows.length > 0) {
      return windows;
    }
  }

  return [];
};

/**
 * Locates the rollout for a particular exec thread. Other jobs and subagents
 * may write newer logs in the same home.
 *
 * @param {string} home - The account's CODEX_HOME
 * @param {string} thread - The id from thread.started
 * @returns {Promise<string | null>} The matching session file
 */
export const findCodexRollout = async (home, thread) => {
  const days = await newestDays(
    join(home, CODEX_SESSIONS_DIR),
    CODEX_WINDOW_SCAN.days
  );
  for (const day of days) {
    const names = await namesNewestFirst(day);
    const file = names.find(
      name =>
        /^rollout-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-(.+)\.jsonl$/.exec(
          name
        )?.[1] === thread
    );
    if (file) {
      return join(day, file);
    }
  }
  return null;
};
