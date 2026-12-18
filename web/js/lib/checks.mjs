import { num, plural } from './format.mjs';

/** @import { CheckAction, CheckItem, CheckStatus } from '../types.d.ts' */

/** Every status, worst first: the order a list of checks is shown in. */
export const CHECK_STATUSES = /** @type {readonly CheckStatus[]} */ (
  Object.freeze(['fail', 'warn', 'info', 'skip', 'ok'])
);

/**
 * A status as the list knows it. Anything else the API might send one day is
 * shown as information rather than hidden or taken for a pass.
 *
 * @param {unknown} status - The status a check came with
 * @returns {CheckStatus} The status
 */
export const checkStatus = status =>
  CHECK_STATUSES.includes(/** @type {CheckStatus} */ (status))
    ? /** @type {CheckStatus} */ (status)
    : 'info';

/**
 * The checks with problems first: failures, then warnings, notes, skipped
 * checks and passes, each group in the order the checks came in.
 *
 * @param {CheckItem[]} checks - The checks
 * @returns {CheckItem[]} A sorted copy
 */
export const sortChecks = checks =>
  checks.toSorted(
    (a, b) =>
      CHECK_STATUSES.indexOf(checkStatus(a.status)) -
      CHECK_STATUSES.indexOf(checkStatus(b.status))
  );

/**
 * How many checks have each status.
 *
 * @param {CheckItem[]} checks - The checks
 * @returns {Record<CheckStatus, number>} The count of each status
 */
export const checkCounts = checks => {
  const counts = { fail: 0, warn: 0, info: 0, skip: 0, ok: 0 };
  for (const check of checks) {
    counts[checkStatus(check.status)] += 1;
  }

  return counts;
};

/**
 * The worst status among the checks, which the summary line takes its icon
 * and tone from.
 *
 * @param {CheckItem[]} checks - The checks
 * @returns {CheckStatus} The worst status, `ok` for no checks
 */
export const worstStatus = checks => {
  const counts = checkCounts(checks);

  return CHECK_STATUSES.find(status => counts[status] > 0) ?? 'ok';
};

/**
 * One line on how the checks went, problems first: `1 failure, 2 warnings,
 * 4 passed`, or `All 4 checks passed`.
 *
 * @param {CheckItem[]} checks - The checks
 * @returns {string} The summary, empty for no checks
 */
export const checksSummary = checks => {
  const counts = checkCounts(checks);
  if (checks.length > 0 && counts.ok === checks.length) {
    return checks.length === 1
      ? 'The check passed'
      : `All ${num(checks.length)} checks passed`;
  }

  return [
    counts.fail > 0 && plural(counts.fail, 'failure'),
    counts.warn > 0 && plural(counts.warn, 'warning'),
    counts.info > 0 && plural(counts.info, 'note'),
    counts.skip > 0 && `${num(counts.skip)} skipped`,
    counts.ok > 0 && `${num(counts.ok)} passed`,
  ]
    .filter(Boolean)
    .join(', ');
};

/** A command at the end of a message, in brackets: `(vespiary git …)`. */
const TRAILING_COMMAND = /^(.*?)\s*\(((?:sudo )?vespiary [^()]+)\)$/s;

/** A whole message that only says what to run as root. */
const RUN_AS_ROOT = /^run (vespiary [^()]+) as root$/;

/**
 * Splits the command a check's message tells you to run off the message, so
 * the row can offer it to copy: `not tested yet (vespiary git accounts test
 * work)` becomes `not tested yet` and the command, `run vespiary install
 * runners as root` the `sudo` command. Any other message stays as it is.
 *
 * @param {string} message - The check's message
 * @returns {{ message: string, action?: CheckAction }} The message, and the
 * command when it named one
 */
export const splitFix = message => {
  const root = RUN_AS_ROOT.exec(message);
  if (root) {
    return { message: 'run as root', action: { command: `sudo ${root[1]}` } };
  }

  const trailing = TRAILING_COMMAND.exec(message);
  if (trailing?.[1]) {
    return {
      message: trailing[1],
      action: { command: /** @type {string} */ (trailing[2]) },
    };
  }

  return { message };
};
