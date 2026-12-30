import { actorOf } from './actors.mjs';
import { plural } from './format.mjs';

const GUARDS = new Map([
  ['numbering', 'New files continue the numbering.'],
  ['no-edit-of-landed', 'Files that landed before stay as they are.'],
  ['one-directory', 'A change stays in one folder.'],
]);

/** @param {unknown} narrow - How a rule shortens its checks
 * @returns {string} The files it runs them for, or nothing for whole checks */
const filesOf = narrow => {
  const { adapter, files } = /** @type {any} */ (narrow ?? {});
  if (adapter) {
    return ', only for tests that use the changed files';
  }
  if (files === '{changed}') {
    return ', only for the changed files';
  }
  return files ? `, only for ${files.join(', ')}` : '';
};

/**
 * Who wrote a rule. Its file names a person, not an id.
 *
 * @param {string} by - e.g. `person:Ana`
 * @returns {string} e.g. `Ana`
 */
export const authorOf = by =>
  /^person:(.+)$/s.exec(by)?.[1] ?? actorOf(by).name;

/**
 * @param {{ check: string, at?: string }} miss - A failure the rule skipped
 * @returns {string} What was missed, and the changed line if a probe found it
 */
export const missText = ({ check, at }) =>
  `Missed a failure in ${check}${at ? ` after a change at ${at}` : ''}`;

/**
 * What changes that do not count mean for whoever trusts a rule.
 *
 * @param {any} rule - A check rule
 * @returns {string} A warning, or nothing without such changes
 */
export const unclearText = ({ unclear }) =>
  unclear > 0
    ? `${plural(unclear, 'change')} stayed unclear: a check failed or hung, but nobody can say in which test. A test that the rule wrongly skips can look like this.`
    : '';

/**
 * What a rule does, in short sentences.
 *
 * @param {any} rule - A check rule
 * @returns {string[]} The sentences that apply
 */
export const describe = rule => {
  const { match, except, selects, narrow, guards, count } = rule;
  const left = [
    rule.omitted > 0 && plural(rule.omitted, 'check'),
    rule.omittedTests > 0 && plural(rule.omittedTests, 'test file'),
  ].filter(Boolean);
  const without = except ? ` except ${except.join(', ')}` : '';
  const size = count > 0 ? ` (${plural(count, 'file')})` : '';

  return [
    `For changes in ${match.join(', ')}${without}${size}, run ${selects.join(', ')}${filesOf(narrow)}.`,
    ...(left.length > 0 ? [`Skips ${left.join(' and ')}.`] : []),
    ...(guards ?? []).map((/** @type {string} */ guard) => GUARDS.get(guard)),
  ];
};

/**
 * What is missing before a rule can be trusted.
 *
 * @param {any} rule - A check rule
 * @returns {string[]} One entry for each kind of evidence, none when complete
 */
export const needsOf = ({ status, missing, misses }) => {
  if (status !== 'draft' || misses.length > 0) {
    return [];
  }
  const { probes, jobs } = missing;
  // Each probe counts as a failure too.
  const failures = missing.failures - probes;
  return [
    probes > 0 && plural(probes, 'more probe'),
    jobs > 0 && plural(jobs, 'more finished job'),
    failures > 0 &&
      `${plural(failures, 'more job')} where a check fails and the rule would have run it`,
  ].filter(text => typeof text === 'string');
};

/**
 * @param {any} last - The job as the rule shows it
 * @returns {boolean} Whether it got through any change
 */
const finished = ({ caught = 0, unnoticed = 0, unclear = 0 }) =>
  caught + unnoticed + unclear > 0;

/**
 * How the last proof job ended.
 *
 * @param {any} last - The job as the rule shows it
 * @returns {string} One sentence
 */
const endingOf = last => {
  const { state, failed, late, missed } = last;
  switch (state) {
    case 'running':
      return 'A proof job is waiting or running.';
    case 'passed':
      return '';
    case 'missed':
      return `With ${missed.from} changed to ${missed.to} in ${missed.file}:${missed.line}, ${missed.checks.join(', ')} failed in a part that the rule skips.`;
    case 'unclean':
      if (late) {
        return `The last proof job counts for nothing: ${failed.join(', ')} passed at the start, but failed later without a change.`;
      }
      return failed?.length
        ? `The last proof job could not start: ${failed.join(', ')} already failed without a change.`
        : 'The last proof job could not start: the checks change files of the project.';
    case 'leftover':
      return 'The last proof job stopped: a change left other files behind.';
    case 'paused':
      return finished(last)
        ? 'The last proof job reached its limit.'
        : 'The last proof job finished no change in time. The checks may be too slow for its time limit.';
    case 'short':
      return 'The last proof job found no more lines to change.';
    default:
      return 'The last proof job ended without a result.';
  }
};

/**
 * How far the proof of a rule is.
 *
 * @param {any} rule - A check rule
 * @returns {string} Short sentences, or nothing before the first proof job
 */
export const proofOf = rule => {
  const { lastProof, probes, required, missing, misses } = rule;
  if (!lastProof) {
    return '';
  }
  const { state } = lastProof;
  const missed = misses.length > 0;
  const goesOn =
    missing.probes > 0 &&
    !['running', 'short'].includes(state) &&
    !(state === 'paused' && !finished(lastProof)) &&
    !missed;

  return [
    !missed &&
      required.probes > 0 &&
      `${Math.min(probes, required.probes)} of ${plural(required.probes, 'probe')} done.`,
    endingOf(lastProof),
    goesOn && 'The next one goes on from there.',
    unclearText(rule),
  ]
    .filter(Boolean)
    .join(' ');
};
