import { basename } from 'node:path';

import { readTail } from '#core/file-tail.mjs';
import { lockEntry } from '#core/lockfile.mjs';
import { scrubText } from '#core/scrub.mjs';
import { redactUserinfo } from '#core/url.mjs';
import { checkName } from '#git/check-name.mjs';

import { FAILURE_TAIL, STDERR_TAIL } from './constants.mjs';

/** @import { JobStatus, OutputCollector, TrackedJob, WrapperRun } from './types.d.ts' */

/** How the failure of a job starts that was stopped for doing nothing. */
export const STALLED = 'stalled: no output and no processor use';

/**
 * Check the CLI's own diagnostics before running hooks or publishing work.
 *
 * @param {WrapperRun} run - Current agent invocation
 * @param {OutputCollector} collector - Parsed agent stream
 * @returns {Promise<string | null>} Permanent provider error, if any
 */
export const configurationFailure = async (run, collector) => {
  const classify = run.adapter?.configurationError;
  if (!classify) {
    return null;
  }
  const log = await readTail(run.files.stderr, 0, {
    maxBytes: STDERR_TAIL.maxBytes,
  });
  return classify(log.text, collector.result().lastError, run.spec.args);
};

/**
 * The last lines of the agent's stderr, short enough for an error message.
 *
 * @param {string} stderrTail - The end of the stderr file
 * @returns {string} At most `FAILURE_TAIL.lines` lines and `FAILURE_TAIL.chars`
 * characters
 */
const shortTail = stderrTail =>
  redactUserinfo(stderrTail)
    .trim()
    .split('\n')
    .slice(-FAILURE_TAIL.lines)
    .join('\n')
    .slice(0, FAILURE_TAIL.chars);

/**
 * The check that ended the job before it had a result. The status holds the
 * results of those before it.
 *
 * @param {TrackedJob} item - The job
 * @param {JobStatus | null} status - Its status
 * @returns {string} Where it ended, or nothing for a job without checks
 */
const duringCheck = ({ state }, status) => {
  const done = status?.mergeReport?.length;
  const check = done === undefined ? null : state.job.metadata.checks?.[done];

  return check ? ` in ${checkName(check)}` : '';
};

/**
 * What the agent's status says went wrong: error flag, exit code, signal, error
 * and stderr.
 *
 * @param {TrackedJob} item - The job
 * @param {JobStatus} status - The status
 * @param {string} tail - The end of stderr
 * @returns {string} The parts that apply, joined
 */
const describeExit = (item, status, tail) => {
  const parts = [];
  if (status.isError) {
    parts.push('the agent reported an error');
  }

  if (status.exitCode !== null && status.exitCode !== 0) {
    parts.push(`exit code ${status.exitCode}`);
  }

  if (status.signal) {
    // Whoever stopped the job stopped the check too, so it is not to blame.
    const check = status.reason === 'exit' ? duringCheck(item, status) : '';
    parts.push(`killed by ${status.signal}${check}`);
  }

  if (status.error) {
    parts.push(redactUserinfo(status.error));
  }

  if (tail) {
    parts.push(tail);
  }

  return parts.join(': ') || 'the agent failed';
};

/**
 * Why there is no status that counts.
 *
 * @param {TrackedJob} item - The job
 * @returns {string} The reason
 */
const missingStatus = ({ statusProblem }) =>
  statusProblem ??
  'the process of this job ended without a result (crash, out of memory or restart)';

/**
 * Whether the job ran for too long. While the daemon is down, and for checks,
 * its wrapper enforces the limit.
 *
 * @param {Pick<TrackedJob, 'stopping'>} item - The job
 * @param {JobStatus | null} status - Its status, if it left one
 * @returns {boolean} True once either stopped it
 */
export const timedOut = ({ stopping }, status) =>
  stopping === 'timeout' || status?.reason === 'timeout';

/**
 * Why the executor stopped a job, if it did for a limit.
 *
 * @param {TrackedJob} item - The job
 * @param {JobStatus | null} status - Its status, if it left one
 * @returns {string | null} The limit it ran into, or null
 */
const stopFailure = (item, status) => {
  if (item.stopping === 'memory-pause') {
    return 'memory pressure persisted for one minute while the job was paused';
  }
  if (item.stopping === 'stalled') {
    return `${STALLED} for ${item.state.stalledMin} min, so Vespiary stopped it. Its log shows where. If it only waited, raise swarm.stallTimeoutMin`;
  }

  return timedOut(item, status)
    ? `timed out after ${item.state.timeoutMin} min (swarm.jobTimeoutMin)${duringCheck(item, status)}`
    : null;
};

/**
 * Why a job failed, for the queue and the operator.
 *
 * @param {TrackedJob} item - The job
 * @param {JobStatus | null} status - Its status, or null when the wrapper died
 * without one
 * @param {string} rawTail - The end of the agent's stderr, or of the setup
 * log when setup failed
 * @returns {string} The failure
 */
export const describeFailure = (item, status, rawTail) => {
  const stderrTail = scrubText(rawTail, Infinity, item.token);
  const tail = shortTail(stderrTail);
  const withTail = tail ? `: ${tail}` : '';
  if (status?.error?.startsWith('blocked: gate failing')) {
    return scrubText(status.error, Infinity, item.token);
  }
  const stopped = stopFailure(item, status);
  if (stopped) {
    return stopped;
  }

  if (!status) {
    return `${missingStatus(item)}${withTail}`;
  }

  if (status.reason === 'provider-config') {
    return scrubText(
      redactUserinfo(status.error ?? 'provider configuration error'),
      Infinity,
      item.token
    );
  }

  if (status.reason === 'spawn-error') {
    return scrubText(
      status.error ?? 'could not start the agent',
      Infinity,
      item.token
    );
  }

  if (status.reason === 'setup-error') {
    const lines = stderrTail
      .split('\n')
      .filter(line => !line.startsWith('[vespiary] '));
    const missing = lines.find(line => lockEntry.test(line));
    const said = shortTail(missing ?? lines.join('\n'));

    return scrubText(
      `${status.error ?? 'the setup command failed'}${said ? `: ${said}` : ''}`,
      Infinity,
      item.token
    );
  }

  return scrubText(describeExit(item, status, tail), Infinity, item.token);
};

/**
 * The last lines of a log, as much as a failure quotes. A job can close its
 * logs to the daemon: its failure counts all the same.
 *
 * @param {string} path - The log
 * @param {boolean} [setup] - Preserve a setup diagnostic above the display tail
 * @returns {Promise<{ text: string, unreadable?: string }>} Its last lines. For
 * a log that cannot be read, a text that says so, its name and why
 */
const tail = async (path, setup = false) => {
  try {
    const { text } = await readTail(path, setup ? 0 : STDERR_TAIL.lines, {
      maxBytes: STDERR_TAIL.maxBytes,
    });

    if (!setup) {
      return { text };
    }
    const lines = (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n');
    const display = lines.slice(-STDERR_TAIL.lines);
    const missing = lines.find(
      line => !line.startsWith('[vespiary] ') && lockEntry.test(line)
    );
    if (missing && !display.includes(missing)) {
      display.splice(0, 1, missing);
    }
    const kept = display.join('\n');
    return { text: kept ? `${kept}\n` : '' };
  } catch (error) {
    const { code } = /** @type {NodeJS.ErrnoException} */ (error);
    const unreadable = `${basename(path)} (${code})`;

    return { text: `its ${unreadable} could not be read`, unreadable };
  }
};

/**
 * The end of the log a failure quotes: the setup log when setup failed, or
 * when the wrapper died without a status before setup finished, else the
 * agent's stderr.
 *
 * @param {{ setup: string, stderr: string }} files - The job's files
 * @param {JobStatus | null} status - Its status, or null when the wrapper died
 * without one
 * @returns {ReturnType<typeof tail>} The log's last lines
 */
export const failureLog = async (files, status) => {
  if (status?.reason === 'setup-error') {
    return tail(files.setup, true);
  }

  if (status === null) {
    const setup = await tail(files.setup);
    const last = setup.text.trimEnd().split('\n').at(-1) ?? '';
    const finished =
      last.startsWith('[vespiary] ') && !last.startsWith('[vespiary] setup: ');
    if (setup.unreadable || (last && !finished)) {
      return setup;
    }
  }

  return tail(files.stderr);
};
