import { randomUUID } from 'node:crypto';
import { link, readdir, rm, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import {
  isNotFound,
  lstatOrNull,
  readJsonFile,
  readTextFile,
  writeFileAtomic,
} from '#core/fs.mjs';

import { ACCOUNT_DIR, LIVE_USAGE_FILE, STOP_FILE } from './constants.mjs';
import { shareTree } from './files.mjs';
import { confirmationFile } from './merge-work.mjs';
import { jobStatusSchema } from './schemas.mjs';

/** @import { Clock, Paths } from '#core/types.d.ts' */
/**
 * @import {
 *   ExecJob,
 *   JobState,
 *   JobStatus,
 *   PidInfo,
 *   TrackedJob,
 * } from './types.d.ts'
 */

/**
 * Whether a file the wrapper wrote belongs to this attempt (files of older
 * wrappers carry no attempt).
 *
 * @param {{ attempt?: string }} file - The pidfile or status
 * @param {TrackedJob} item - The job
 * @returns {boolean} True unless it names another attempt
 */
const ofThisAttempt = (file, item) =>
  file.attempt === undefined || file.attempt === item.state.attempt;

/**
 * A job as this node tracks it, from its leased job and state.
 *
 * @param {Clock} clock - The daemon's clock: the lease counts as renewed now
 * @param {ExecJob} job - The leased job
 * @param {JobState} state - Its executor state
 * @returns {TrackedJob} The tracked job
 */
export const newTrackedJob = (clock, job, state) => ({
  id: job.id,
  token: job.leaseToken,
  state,
  pid: null,
  stopping: null,
  signalled: false,
  finishing: false,
  settled: false,
  renewedAt: clock.now(),
  killTimer: null,
});

/**
 * This attempt's pidfile.
 *
 * @param {Paths} paths - The daemon's paths
 * @param {TrackedJob} item - The job
 * @returns {Promise<PidInfo | null>} The pids, or null when missing or left by
 * another attempt
 */
export const readPid = async (paths, item) => {
  /** @type {PidInfo | null} */
  const info = await readJsonFile(paths.job(item.id).pidfile);
  if (!info || !Number.isInteger(info.pid)) {
    return null;
  }

  return ofThisAttempt(info, item) ? info : null;
};

/**
 * This attempt's status.
 *
 * @param {Paths} paths - The daemon's paths
 * @param {TrackedJob} item - The job
 * @returns {Promise<JobStatus | null>} The status, or null while it runs (or
 * for a late write by another attempt)
 */
export const readStatus = async (paths, item) => {
  const raw = await readJsonFile(paths.job(item.id).status);
  const parsed = jobStatusSchema.safeParse(raw);
  if (!parsed.success) {
    return null;
  }

  return ofThisAttempt(parsed.data, item) ? parsed.data : null;
};

/**
 * A retry starts clean: the previous attempt's status, pidfile, result and stop
 * request must not be read as this one's. Its output, stderr and setup logs are kept next
 * to the new ones as `<file>.<attempt>`.
 *
 * @param {Paths} paths - The daemon's paths
 * @param {ExecJob} job - The job
 * @returns {Promise<void>}
 */
export const resetAttempt = async (paths, job) => {
  const files = paths.job(job.id);
  const stale = [
    files.status,
    join(files.dir, LIVE_USAGE_FILE),
    files.pidfile,
    files.result,
    join(files.dir, STOP_FILE),
  ];
  for (const file of stale) {
    await rm(file, { force: true });
  }

  const archive = randomUUID();
  for (const file of [files.output, files.stderr, files.setup]) {
    try {
      // rename would replace an earlier archive at the same path.
      await link(file, `${file}.${archive}`);
    } catch (error) {
      if (isNotFound(error)) {
        continue;
      }
      throw error;
    }
    await unlink(file);
  }
};

/**
 * Preserve bounded message input and only the expected regular confirmation.
 * Recreate the marker empty so no agent-controlled contents survive.
 *
 * @param {string} dir - The directory to empty
 * @param {string} [base] - Incoming merge commit from the launch
 * @returns {Promise<void>}
 */
export const clearScratch = async (dir, base) => {
  const marker = base && join(dir, confirmationFile(base));
  let confirmation;
  if (marker) {
    confirmation = await lstatOrNull(marker);
  }
  const path = join(dir, 'commit-message');
  const message = await readTextFile(path, { maxBytes: 65537 }).catch(
    () => null
  );
  const names = await readdir(dir).catch(() => []);
  for (const name of names) {
    await rm(join(dir, name), { recursive: true, force: true }).catch(() => {});
  }
  if (marker && confirmation?.isFile()) {
    await writeFileAtomic(marker, '', { mode: 0o660 });
  }
  if (message) {
    await writeFileAtomic(path, message, { mode: 0o660 });
  }
};

/**
 * CLIs close a login they refreshed to everyone else. The old refresh token is
 * spent, so the account stays signed out unless the daemon can take this one.
 * @param {string} dir - Job directory
 */
export const shareAccount = async dir => {
  await shareTree(join(dir, ACCOUNT_DIR)).catch(() => {});
};
