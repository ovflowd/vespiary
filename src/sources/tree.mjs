import { lstat, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { invalid } from '#core/errors.mjs';

import { collisions, excluded, pathProblem } from './names.mjs';

/** @import { ExtractReport, SyncOptions } from './types.d.ts' */

/**
 * Drops a path from a pulled tree, and says why in the report.
 *
 * @param {ExtractReport} report - The report
 * @param {{ full: string, path: string, reason: string }} entry - The local
 * path, its relative path and why it is dropped
 * @returns {Promise<void>}
 */
const drop = async (report, { full, path, reason }) => {
  await rm(full, { recursive: true, force: true });
  report.skipped.push({ path, reason });
};

/**
 * Checks one folder of a pulled tree and recurses into its subfolders.
 *
 * @param {string} root - The tree's root
 * @param {string} prefix - This folder's relative path, '' at the root
 * @param {{ report: ExtractReport, sync: SyncOptions, seen: string[] }}
 * state - The running report, the limits and every kept path
 * @returns {Promise<void>}
 */
const walk = async (root, prefix, state) => {
  const { report, sync } = state;
  const dir = prefix ? join(root, ...prefix.split('/')) : root;
  const names = await readdir(dir);

  for (const name of names.toSorted()) {
    const path = prefix ? `${prefix}/${name}` : name;
    const full = join(dir, name);
    const info = await lstat(full);
    const problem = pathProblem(path);

    if (problem) {
      await drop(report, { full, path, reason: problem });
    } else if (excluded(path, sync.exclude)) {
      await rm(full, { recursive: true, force: true });
    } else if (info.isSymbolicLink()) {
      await drop(report, { full, path, reason: 'symbolic link' });
    } else if (info.isDirectory()) {
      state.seen.push(path);
      await walk(root, path, state);
    } else if (info.isFile()) {
      state.seen.push(path);
      report.files += 1;
      report.bytes += info.size;
    } else {
      await drop(report, { full, path, reason: 'not a regular file' });
    }

    if (report.files > sync.maxFiles) {
      throw invalid(`the remote holds more than ${sync.maxFiles} files`);
    }

    if (report.bytes > sync.maxBytes) {
      throw invalid(`the remote holds more than ${sync.maxBytes} bytes`);
    }
  }
};

/**
 * Checks a freshly pulled tree before it is committed: unsafe names,
 * symbolic links and anything not a regular file or folder are removed and
 * listed; excluded paths are removed; names colliding by case or Unicode
 * normalisation, and trees over the limits, are refused.
 *
 * @param {string} root - The pulled tree
 * @param {SyncOptions} sync - The project's limits and excludes
 * @param {ExtractReport['skipped']} [skipped] - What the pull itself skipped
 * @returns {Promise<ExtractReport>} Files, bytes and what was skipped
 */
export const checkTree = async (root, sync, skipped = []) => {
  /** @type {ExtractReport} */
  const report = { files: 0, bytes: 0, skipped: [...skipped] };
  /** @type {string[]} */
  const seen = [];
  await walk(root, '', { report, sync, seen });
  const clashes = collisions(seen);

  if (clashes.length > 0) {
    throw invalid(
      `names that differ only by case or Unicode form: ${clashes.slice(0, 5).join(', ')}`
    );
  }

  return report;
};
