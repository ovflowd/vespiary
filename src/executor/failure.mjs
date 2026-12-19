import { readTail } from '#core/fs.mjs';
import { scrubText } from '#core/scrub.mjs';
import { redactUserinfo } from '#core/url.mjs';
import {
  AUTH_FAILURE,
  MODEL_REJECTION,
  SHORT_RATE_LIMIT_PATTERN,
  usageLimitOf,
} from '#providers/limits.mjs';

import { FAILURE_TAIL, STDERR_TAIL } from './constants.mjs';

/** @import { JobStatus, TrackedJob } from './types.d.ts' */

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
 * What the agent's status says went wrong: error flag, exit code, signal, error
 * and stderr.
 *
 * @param {JobStatus} status - The status
 * @param {string} tail - The end of stderr
 * @returns {string} The parts that apply, joined
 */
const describeExit = (status, tail) => {
  const parts = [];
  if (status.isError) {
    parts.push('the agent reported an error');
  }

  if (status.exitCode !== null && status.exitCode !== 0) {
    parts.push(`exit code ${status.exitCode}`);
  }

  if (status.signal) {
    parts.push(`killed by ${status.signal}`);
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
  if (item.stopping === 'timeout') {
    return `timed out after ${item.state.timeoutMin} min (swarm.jobTimeoutMin)`;
  }

  if (!status) {
    return `the agent process died without writing a status (crash, OOM or reboot)${withTail}`;
  }

  if (status.reason === 'spawn-error') {
    return scrubText(
      status.error ?? 'could not start the agent',
      Infinity,
      item.token
    );
  }

  if (status.reason === 'setup-error') {
    const said = shortTail(
      stderrTail
        .split('\n')
        .filter(line => !line.startsWith('[vespiary] '))
        .join('\n')
    );

    return scrubText(
      `${status.error ?? 'the setup command failed'}${said ? `: ${said}` : ''}`,
      Infinity,
      item.token
    );
  }

  return scrubText(describeExit(status, tail), Infinity, item.token);
};

/**
 * The last lines of a log, as much as a failure quotes.
 *
 * @param {string} path - The log
 * @returns {Promise<{ text: string }>} Its last lines
 */
const tail = path =>
  readTail(path, STDERR_TAIL.lines, { maxBytes: STDERR_TAIL.maxBytes });

/**
 * The end of the log a failure quotes: the setup log when setup failed, or
 * when the wrapper died without a status before setup finished, else the
 * agent's stderr.
 *
 * @param {{ setup: string, stderr: string }} files - The job's files
 * @param {JobStatus | null} status - Its status, or null when the wrapper died
 * without one
 * @returns {Promise<{ text: string }>} The log's last lines
 */
export const failureLog = async (files, status) => {
  if (status?.reason === 'setup-error') {
    return tail(files.setup);
  }

  if (status === null) {
    const setup = await tail(files.setup);
    const last = setup.text.trimEnd().split('\n').at(-1) ?? '';
    const finished =
      last.startsWith('[vespiary] ') && !last.startsWith('[vespiary] setup: ');
    if (last && !finished) {
      return setup;
    }
  }

  return tail(files.stderr);
};
/**
 * @param {JobStatus} status - Failed run
 * @param {string} output - Diagnostic
 * @param {number} now - Failure time
 */
export const providerLimit = (status, output, now) => {
  if (AUTH_FAILURE.test(output)) {
    return null;
  }
  const temporary =
    status.reason !== 'setup-error' &&
    (SHORT_RATE_LIMIT_PATTERN.test(output) ||
      /service unavailable/i.test(output) ||
      (status.reason === 'spawn-error' &&
        /ENOENT|EACCES|not found/i.test(output)));
  return (
    usageLimitOf(output, now) ??
    (temporary
      ? {
          text: SHORT_RATE_LIMIT_PATTERN.test(output)
            ? 'rate limited'
            : 'provider unavailable',
          resetsAt: null,
        }
      : null)
  );
};

/**
 * A missing executable also gets a retry delay, but needs verification once installed.
 * @param {JobStatus} status - Failed run
 * @param {string} output - Diagnostic
 * @param {import('#providers/types.d.ts').UsageLimit|null} limit - Retry delay
 */
export const providerBroken = (status, output, limit) => {
  if (status.reason === 'setup-error') {
    return false;
  }
  if (AUTH_FAILURE.test(output)) {
    return true;
  }
  if (SHORT_RATE_LIMIT_PATTERN.test(output)) {
    return false;
  }
  if (status.reason === 'spawn-error') {
    return true;
  }
  return (
    !limit &&
    (MODEL_REJECTION.test(output) ||
      (status.reason === 'exit' && Boolean(status.signal)) ||
      /segmentation fault|panicked at|command not found|fatal error: runtime/i.test(
        output
      ))
  );
};
