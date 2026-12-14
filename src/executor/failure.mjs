import { FAILURE_TAIL } from './constants.mjs';

/** @import { JobStatus, TrackedJob } from './types.d.ts' */

/**
 * The last lines of the agent's stderr, short enough for an error message.
 *
 * @param {string} stderrTail - The end of the stderr file
 * @returns {string} At most `FAILURE_TAIL.lines` lines and `FAILURE_TAIL.chars`
 * characters
 */
const shortTail = stderrTail =>
  stderrTail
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
    parts.push(status.error);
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
 * @param {string} stderrTail - The end of the agent's stderr
 * @returns {string} The failure
 */
export const describeFailure = (item, status, stderrTail) => {
  const tail = shortTail(stderrTail);
  const withTail = tail ? `: ${tail}` : '';
  if (item.stopping === 'timeout') {
    return `timed out after ${item.state.timeoutMin} min (swarm.jobTimeoutMin)`;
  }

  if (!status) {
    return `the agent process died without writing a status (crash, OOM or reboot)${withTail}`;
  }

  if (status.reason === 'spawn-error') {
    return status.error ?? 'could not start the agent';
  }

  if (status.reason === 'setup-error') {
    return `${status.error ?? 'the setup command failed'}${withTail}`;
  }

  return describeExit(status, tail);
};
