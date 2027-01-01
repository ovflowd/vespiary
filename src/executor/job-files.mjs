import { createHmac, randomUUID } from 'node:crypto';
import { lstat, readdir, rename, rm } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';

import { writeFileAtomic } from '#core/atomic-write.mjs';
import { isNotFound } from '#core/file-entry.mjs';
import { lstatOrNull, readJsonFile, readTextFile } from '#core/fs.mjs';

import { withoutReports, withoutSeen } from './check-report.mjs';
import {
  ACCOUNT_DIR,
  CHECK_WAIT_FILE,
  FIX_ACCOUNT_DIR,
  LAUNCH_FILE,
  LIVE_USAGE_FILE,
  STOP_FILE,
  WRAPPER_LOG_FILE,
} from './constants.mjs';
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
 * The status file and the cluster request that carries its result each have
 * this limit. JSON can use up to six bytes per character of result text.
 */
const STATUS_MAX_BYTES = 1024 * 1024;

/** The longest pid file that is read, which holds a few numbers. */
export const PID_MAX_BYTES = 65_536;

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
 * @param {Clock} clock - Fallback for jobs without a local send time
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
  renewedAt: job.leaseSentAt ?? clock.now(),
  killTimer: null,
});

/**
 * A JSON file of the job's folder. Any job of the agent user can close it to
 * the daemon or put something else in its place. What cannot be read counts as
 * missing, so that this job still ends and the ones after it are checked.
 *
 * @template T
 * @param {string} path - The file
 * @param {TrackedJob | null} item - The job, which gets the file's name and
 * what is wrong with it, never what it holds. Null for a file that nothing
 * waits for
 * @param {number} [maxBytes] - The longest that is read
 * @returns {Promise<T | null | undefined>} Its contents, null when it is missing
 * or not valid, undefined when it cannot be read
 */
export const readJobFile = async (path, item, maxBytes = STATUS_MAX_BYTES) => {
  let problem;
  try {
    const info = await lstat(path);
    if (info.isFile() && info.size <= maxBytes) {
      // Whatever is there by now: this follows no link, waits for no pipe and
      // reads no more than that.
      return await readJsonFile(path, { maxBytes });
    }

    problem = info.isFile() ? 'too long' : 'not a regular file';
  } catch (error) {
    if (isNotFound(error)) {
      return null;
    }

    problem = /** @type {NodeJS.ErrnoException} */ (error).code ?? 'error';
  }

  if (item) {
    item.unreadable = `${basename(path)} (${problem})`;
  }

  return undefined;
};

/**
 * What this attempt's pidfile says.
 *
 * @param {Paths} paths - The daemon's paths
 * @param {TrackedJob} item - The job
 * @returns {Promise<PidInfo | null>} The pids, or null when missing or left by
 * another attempt
 */
export const readPidFile = async (paths, item) => {
  /** @type {PidInfo | null | undefined} */
  const info = await readJobFile(
    paths.job(item.id).pidfile,
    item,
    PID_MAX_BYTES
  );
  if (!info || !Number.isInteger(info.pid)) {
    return null;
  }

  return ofThisAttempt(info, item) ? info : null;
};

/**
 * The pids of this attempt. An isolated job can write the pidfile, so there it
 * only adds the agent's pid to the wrapper the agent launcher named.
 *
 * @param {Paths} paths - The daemon's paths
 * @param {TrackedJob} item - The job
 * @returns {Promise<PidInfo | null>} The pids, or null when unknown
 */
export const readPid = async (paths, item) => {
  const { launcher, wrapper } = item.state;
  if (launcher === 'isolated' && !wrapper) {
    return null;
  }
  const info = await readPidFile(paths, item);

  return wrapper
    ? { ...info, pid: wrapper.pid, startTime: wrapper.startTime }
    : info;
};

/**
 * @param {Paths} paths - The daemon's paths
 * @param {TrackedJob} item - The job
 * @returns {Promise<boolean>} Whether its wrapper says that it waits for its
 * turn to run checks
 */
export const waitsForChecks = async (paths, item) => {
  /** @type {{ attempt?: string } | null | undefined} */
  const mark = await readJobFile(
    join(paths.job(item.id).dir, CHECK_WAIT_FILE),
    null,
    PID_MAX_BYTES
  );
  return Boolean(mark) && ofThisAttempt(mark ?? {}, item);
};

/**
 * What proves that the wrapper wrote a status.
 *
 * @param {object} status - The status
 * @param {string} key - The key the daemon gave this wrapper
 * @returns {string} The digest
 */
const statusDigest = (status, key) =>
  createHmac('sha256', key).update(JSON.stringify(status)).digest('hex');

/**
 * @param {JobStatus} status - The status
 * @returns {boolean} Whether the file or the request of its result has no room
 * for it
 */
const isTooLong = status =>
  Buffer.byteLength(JSON.stringify(status)) > STATUS_MAX_BYTES - 32 * 1024;

/**
 * A status as the wrapper writes it: signed when the daemon gave it a key.
 *
 * @param {JobStatus} status - The status
 * @param {string} [key] - The key
 * @returns {JobStatus & { signature?: string }} What goes into the file
 */
export function signStatus(status, key) {
  let bounded = status;
  // The result text and usage are only known now. Leave room for the
  // signature, lease and result summary. Drop whole reports before signing, and
  // before them what was only seen.
  if (status.checkRuns?.some(run => run.seen) && isTooLong(bounded)) {
    bounded = { ...status, checkRuns: withoutSeen(status.checkRuns) };
  }
  if (bounded.checkRuns?.some(run => run.compact) && isTooLong(bounded)) {
    bounded = { ...bounded, checkRuns: withoutReports(bounded.checkRuns) };
  }
  return key ? { ...bounded, signature: statusDigest(bounded, key) } : bounded;
}

/**
 * Whether the job's own wrapper wrote a status. It never writes one that cannot
 * be worked out, such as lists nested too deeply to write them out again.
 *
 * @param {object} status - What the file says, without the signature
 * @param {unknown} signature - The signature in it
 * @param {string} key - The key the daemon gave the wrapper
 * @returns {boolean} True when it did
 */
const isOwnStatus = (status, signature, key) => {
  try {
    return signature === statusDigest(status, key);
  } catch {
    return false;
  }
};

/**
 * Whether other work is approved, checked or merged on the word of a job.
 *
 * @param {ExecJob} job - The job
 * @returns {boolean} True for reviews, triage and the merge queue's jobs
 */
const decides = ({ kind, createdBy }) =>
  kind === 'review' ||
  createdBy === 'merge-queue' ||
  createdBy === 'review-triage';

/**
 * This attempt's status. An isolated job's counts only with the signature of
 * its own wrapper. An older daemon gave it no key: such a job ends as it says,
 * but proves nothing about checks, and one that decides about other work has
 * to run again.
 *
 * @param {Paths} paths - The daemon's paths
 * @param {TrackedJob} item - The job, which gets why a status does not count
 * @returns {Promise<JobStatus | null>} The status, or null while it runs (or
 * for a late write by another attempt, or by anything but the wrapper)
 */
export const readStatus = async (paths, item) => {
  /** @type {(JobStatus & { signature?: string }) | null | undefined} */
  const raw = await readJobFile(paths.job(item.id).status, item);
  const { signature, ...status } = raw ?? {};
  const { job, launcher, statusKey } = item.state;
  const parsed = jobStatusSchema.safeParse(status);
  item.statusProblem =
    raw === undefined
      ? `its ${item.unreadable} could not be read, so nothing says how it ended`
      : undefined;
  if (!parsed.success || !ofThisAttempt(parsed.data, item)) {
    return null;
  }
  if (statusKey && !isOwnStatus(status, signature, statusKey)) {
    item.forged = true;
    item.statusProblem =
      "its status.json did not come from the job's own wrapper, so it does not count";
    return null;
  }
  if (launcher === 'isolated' && !statusKey) {
    if (decides(job)) {
      item.statusProblem =
        'it started before Vespiary was updated, so nothing proves its result and it has to run again';
      return null;
    }
    delete parsed.data.gatePassed;
    delete parsed.data.checkRuns;
    delete parsed.data.mergeReport;
  }

  return parsed.data;
};

/**
 * Moves a folder out of the place of a file, under another name beside it.
 *
 * @param {string} path - Where a file goes
 * @param {string} name - What to put after its name
 * @returns {Promise<void>}
 */
const moveFolder = async (path, name) => {
  const info = await lstatOrNull(path);
  if (info?.isDirectory()) {
    await rename(path, `${path}.${name}`);
  }
};

/**
 * A retry starts clean: the previous attempt's status, pidfile, result and stop
 * request must not be read as this one's. Its output, stderr and setup logs are kept next
 * to the new ones as `<file>.<attempt>`, whatever a job put in their place, as
 * is a folder in the place of another file.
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
    join(files.dir, CHECK_WAIT_FILE),
  ];
  const logs = [files.output, files.stderr, files.setup];
  const written = [files.prompt, LAUNCH_FILE, WRAPPER_LOG_FILE].map(name =>
    resolve(files.dir, name)
  );
  const archive = randomUUID();
  for (const file of [...stale, ...written]) {
    await moveFolder(file, archive);
  }
  for (const file of stale) {
    await rm(file, { force: true });
  }

  for (const file of logs) {
    try {
      // No link: the kernel refuses one to a file of another user, which a
      // job can leave here. The name is new, so this replaces nothing.
      await rename(file, `${file}.${archive}`);
    } catch (error) {
      if (!isNotFound(error)) {
        throw error;
      }
    }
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
  await shareTree(join(dir, FIX_ACCOUNT_DIR)).catch(() => {});
};
