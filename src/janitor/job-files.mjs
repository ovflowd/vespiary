import { readdir, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { DAY_MS, HOUR_MS } from '#core/constants.mjs';
import { isNotFound } from '#core/fs.mjs';

import {
  GZIP_MIN_BYTES,
  GZIP_SAVING,
  JOB_LOG_FILES,
  LOG_FILE,
  LOG_GZIP_HOURS,
} from './constants.mjs';
import {
  gzipFile,
  inUse,
  listDirs,
  lstatOrNull,
  newestMtime,
  safeRemoveTree,
  treeSize,
} from './files.mjs';
import { byLevel, jobActive, keep, perform } from './utils.mjs';

/** @import { JanitorPass } from './types.d.ts' */

/**
 * Deletes a log past the retention, or gzips one that sat idle long enough.
 *
 * @param {JanitorPass} pass - The running pass
 * @param {string} file - The log
 * @param {{ gzipMs: number, deleteMs: number }} ages - When to gzip and when to
 * delete
 * @returns {Promise<void>}
 */
const cleanFile = async (pass, file, { gzipMs, deleteMs }) => {
  const info = await lstatOrNull(file);
  if (!info?.isFile() || pass.busy.has(file)) {
    return;
  }

  const age = pass.now - info.mtimeMs;
  if (age > deleteMs) {
    if (pass.apply) {
      await rm(file, { force: true });
    }

    pass.record({
      what: 'log',
      path: file,
      bytes: info.size,
      done: true,
      note: `older than ${pass.retentionDays}d`,
    });

    return;
  }

  if (file.endsWith('.gz') || age <= gzipMs || info.size <= GZIP_MIN_BYTES) {
    return;
  }

  await perform(
    pass,
    {
      what: 'log-gzip',
      path: file,
      bytes: Math.round(info.size * GZIP_SAVING),
      keptBytes: 0,
      note: `idle ${Math.floor(age / HOUR_MS)}h`,
    },
    () => gzipFile(file)
  );
};

/**
 * Gzips idle logs and deletes the ones past the retention.
 *
 * @param {JanitorPass} pass - The running pass
 * @param {string[]} files - The logs, plain or gzipped
 * @returns {Promise<void>}
 */
const cleanFiles = async (pass, files) => {
  const ages = {
    gzipMs: byLevel(LOG_GZIP_HOURS, pass.level) * HOUR_MS,
    deleteMs: pass.retentionDays * DAY_MS,
  };
  for (const file of files) {
    await cleanFile(pass, file, ages);
  }
};

/**
 * Deletes a finished job's scratch directory once it sat idle long enough.
 *
 * @param {JanitorPass} pass - The running pass
 * @param {string} scratch - The scratch directory
 * @returns {Promise<void>}
 */
const cleanScratch = async (pass, scratch) => {
  const info = await lstatOrNull(scratch);
  if (!info?.isDirectory()) {
    return;
  }

  if (inUse(scratch, pass.busy)) {
    keep(pass, {
      what: 'scratch',
      path: scratch,
      bytes: 0,
      note: 'kept: a process uses it',
    });

    return;
  }

  const touched = await newestMtime(scratch);
  const age = pass.now - touched;
  if (age < pass.idleMs) {
    return;
  }

  const size = await treeSize(scratch);
  await perform(
    pass,
    {
      what: 'scratch',
      path: scratch,
      bytes: size,
      note: `idle ${Math.floor(age / HOUR_MS)}h`,
    },
    () => safeRemoveTree(scratch, [pass.paths.jobsDir])
  );
};

/**
 * Scratch directories of finished jobs, and their logs: gzip when idle, delete
 * after the retention. The prompt, the result and status.json are kept (the
 * dashboard and the orchestrator read them).
 *
 * @param {JanitorPass} pass - The running pass
 * @returns {Promise<void>}
 */
export const cleanJobDirs = async pass => {
  const jobDirs = await listDirs(pass.paths.jobsDir);
  for (const dir of jobDirs) {
    const active = await jobActive(pass, basename(dir));
    if (active) {
      continue;
    }

    await cleanScratch(pass, join(dir, 'scratch'));
    const files = JOB_LOG_FILES.flatMap(name => [
      join(dir, name),
      join(dir, `${name}.gz`),
    ]);
    await cleanFiles(pass, files);
  }
};

/**
 * The daemon's own logs: gzip when idle, delete after the retention.
 *
 * @param {JanitorPass} pass - The running pass
 * @returns {Promise<void>}
 */
export const cleanLogDir = async pass => {
  const dir = pass.paths.logs;
  let names;
  try {
    names = await readdir(dir);
  } catch (error) {
    if (isNotFound(error)) {
      return;
    }

    throw error;
  }

  const files = names
    .filter(name => LOG_FILE.test(name))
    .map(name => join(dir, name));
  await cleanFiles(pass, files);
};
