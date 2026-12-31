import { useRef } from 'preact/hooks';

import { api } from './api.mjs';
import { plural, spacedDuration, truncate } from './format.mjs';
import { useResource } from './use-resource.mjs';

/** @import { CheckLabel, CheckOverview, KnownCheck, KnownFailures, ShownTest } from '../check-types.d.ts' */
/** @import { Resource, Tone } from '../types.d.ts' */

/** @typedef {{id:string,labels:CheckLabel[],text:string}} Note What is known about a failure */
/** @typedef {{labels:CheckLabel[],flaky:number,usualMs?:number|null}} Known */

/** @type {Record<CheckLabel,{text:string,tone:Tone}>} */
export const LABELS = {
  flaky: { text: 'Known flaky', tone: 'warn' },
  breaks: { text: 'Breaks often', tone: 'warn' },
  slow: { text: 'Slow', tone: 'info' },
};
/** What a check did when a job ended, landed or GitHub finished a run. */
const EVENTS = ['ci.updated', 'merge.updated', 'job.succeeded', 'job.failed'];

/** How the checks of a project did, live.
 * @param {string} project - Project id
 * @returns {Resource<CheckOverview[]>} One entry for each check */
export const useProjectChecks = project =>
  useResource(
    async signal => {
      const { checks } = await api.get(
        `/projects/${encodeURIComponent(project)}/checks`,
        { signal }
      );
      return checks;
    },
    [project],
    { events: EVENTS }
  );

/** What explains the failed checks of some jobs. It is read once for those jobs:
 * what they failed is stored when they end.
 * @param {string} project - Project id
 * @param {string[]} jobs - Jobs with failed checks, or none to ask nothing
 * @returns {KnownFailures|null} It, once it is there. Until then, or if it cannot be read, the last answer about this project */
export const useKnownFailures = (project, jobs) => {
  const last = useRef(
    /** @type {{project:string,known:KnownFailures|null}|undefined} */ (
      undefined
    )
  );
  const failed = jobs.toSorted().join(',');
  const { data } = useResource(
    async signal => {
      if (!failed) {
        return { project, known: null };
      }
      const known = await api.get(
        `/projects/${encodeURIComponent(project)}/checks?failed=${encodeURIComponent(failed)}`,
        { signal }
      );
      // Right after a change the answer is still the one before.
      return { project, known };
    },
    [project, failed]
  );
  last.current = data ?? last.current;
  return last.current?.project === project ? last.current.known : null;
};

/** @param {number|null|undefined} ms - Time of a check
 * @returns {string} It as people say it */
const about = ms => {
  const time = ms ?? 0;
  const unit = time < 60_000 ? 1000 : 60_000;
  return spacedDuration(Math.max(1, Math.round(time / unit)) * unit);
};

/** @param {CheckOverview['silent']} silent - Branches without results
 * @returns {string} That their newest runs say nothing, if there are any */
const silenceOf = silent => {
  if (silent.length > 1) {
    return `The last runs on ${silent.length} branches ended without a result.`;
  }
  const [only] = silent;
  return only
    ? `The last ${plural(only.commits, 'run')}${only.branch ? ` on ${only.branch}` : ''} ended without a result.`
    : '';
};

/** @param {CheckOverview} check - Check of a project
 * @returns {string} How it does, in one line */
export const summaryOf = ({
  share,
  usualMs,
  unclear,
  silent,
  stopped,
  runs,
}) => {
  const known = runs.filter(run => run.result !== 'unclear');
  const usual = usualMs === null ? '' : `, usually ${about(usualMs)}`;
  const red = known.length === 1 && known[0].result === 'failed';
  const few =
    known.length > 0 &&
    `${plural(known.length, 'run')} so far${red ? ', it failed' : ''}.`;
  const lost = unclear - silent.reduce((sum, { commits }) => sum + commits, 0);
  return [
    silenceOf(silent),
    share ? `Passed ${share.passed} of the last ${share.of}${usual}.` : few,
    lost > 0 && `${lost}${silent.length ? ' more' : ''} without a result.`,
    stopped > 0 && `Stopped ${plural(stopped, 'change')}.`,
  ]
    .filter(Boolean)
    .join(' ');
};

/** @param {string} what - The subject, such as "This check"
 * @param {Known} known - Its numbers
 * @param {CheckLabel} label - What to explain
 * @returns {string} One sentence */
const because = (what, { flaky, usualMs }, label) =>
  ({
    flaky: `${what} passed and failed on the same commit, on ${plural(flaky, 'commit')}.`,
    breaks: `${what} broke with at least three different changes lately.`,
    slow: `${what} usually takes ${about(usualMs)}.`,
  })[label];

/** @param {CheckOverview} check - Check with labels
 * @returns {string} Why it has them */
export const reasonsOf = check =>
  check.labels
    .map((label, i) => because(i ? 'It' : 'This check', check, label))
    .join(' ');

/** @param {ShownTest} test - Notable test
 * @returns {string} What happened to it */
export const testLine = ({ failed, flaky, longestMs, seen }) =>
  [
    failed > 0 && `failed on ${plural(failed, 'commit')}`,
    flaky > 0 &&
      `passed and failed on the same commit, on ${plural(flaky, 'commit')}`,
    // Playwright prints 88 seconds as "1.5m".
    longestMs !== null &&
      `took up to ${seen ? 'about ' : ''}${spacedDuration(longestMs)}`,
  ]
    .filter(Boolean)
    .join(', ');

/** Being slow explains no failure.
 * @param {CheckLabel[]} labels - Of a check or a test
 * @returns {CheckLabel[]} Those that say something about a failure */
const explaining = labels => labels.filter(label => label !== 'slow');

/** @param {string} what - The subject, such as "This check"
 * @param {Known} known - Its numbers, with the labels to explain
 * @returns {string} What that says about one failure of it */
const beside = (what, known) =>
  known.labels[0] === 'flaky'
    ? `${what} also failed by chance on ${plural(known.flaky, 'commit')}.`
    : because(what, known, known.labels[0]);

/** Chance does not explain the tests that failed beside a flaky one.
 * @param {KnownCheck['tests']} tests - Known tests of the check
 * @param {string[]} failed - Ids of the tests that failed
 * @param {CheckLabel[]} labels - What the note says about one of them
 * @returns {string} One more sentence, if there are any */
const besides = (tests, failed, labels) => {
  const flaky = tests.filter(own => own.labels.includes('flaky'));
  const rest = failed.filter(id => !flaky.some(own => own.id === id));
  if (labels[0] !== 'flaky' || !rest.length) {
    return '';
  }
  return rest.length > 1
    ? ' Other tests failed too.'
    : ' Another test failed too.';
};

/** The label of a test that failed, or else of the check. If tests failed that
 * nobody knows as flaky, chance is no reason to think of.
 * @param {KnownCheck} check - Failed check
 * @param {string[]|null} failed - Ids of the tests that failed, empty if not all are known, or nothing if the report names none
 * @param {boolean} several - Whether other checks failed beside it
 * @returns {Note[]} What is known, if anything */
const noteOn = (check, failed, several) => {
  const { id, name, tests } = check;
  const test = tests.find(
    own => explaining(own.labels).length && failed?.includes(own.id)
  );
  if (test && failed) {
    const labels = explaining(test.labels);
    const text = beside(`The test “${test.name}”`, { ...test, labels });
    return [{ id, labels, text: text + besides(tests, failed, labels) }];
  }
  const labels = explaining(check.labels).filter(
    label => label !== 'flaky' || failed === null
  );
  const what = several ? `The check “${truncate(name, 60)}”` : 'This check';
  return labels.length
    ? [{ id, labels, text: beside(what, { ...check, labels }) }]
    : [];
};

/** @param {unknown} runs - What the node measured
 * @returns {any[]} The checks that were red in the end, because of the change */
export const failedRuns = runs => {
  const own = /** @type {any[]} */ (Array.isArray(runs) ? runs : []).filter(
    run => run && run.state !== 'target'
  );
  const last = new Map(own.map(run => [run.index, run]));
  return [...last.values()].filter(
    run => run.code !== 0 && run.reason === 'exit' && run.state !== 'inherited'
  );
};

/** A report packs the id of a failed test and the digest of its message, 32 bytes
 * each, into one string.
 * @param {string} packed - Both, as URL-safe Base64
 * @returns {string} The id */
const idOf = packed =>
  Array.from(
    atob(packed.replaceAll('-', '+').replaceAll('_', '/')).slice(0, 32),
    byte => byte.charCodeAt(0).toString(16).padStart(2, '0')
  ).join('');

/** @param {any} run - Failed check. An older node lists every test
 * @returns {string[]|null} Ids of the tests that failed, if it names any */
const failedTests = ({ compact, tests }) => {
  /** @type {string[]} */
  const failed = compact
    ? compact.failures.map((/** @type {[string]} */ [packed]) => idOf(packed))
    : (tests ?? [])
        .filter((/** @type {any} */ test) => test.status === 'failed')
        .map((/** @type {any} */ test) => test.id);
  return failed.length ? failed : null;
};

/** @param {KnownFailures|null} known - What the project knows
 * @param {any[]} runs - Failed checks of a job
 * @returns {Note[]} What is known about them */
export const notesOnRuns = (known, runs) =>
  runs.flatMap(run => {
    const check = known?.checks.find(({ id }) => id === run.commandId);
    return check ? noteOn(check, failedTests(run), runs.length > 1) : [];
  });

/** @param {any} entry - Entry of the merge queue
 * @returns {string[]} The job that ran its own checks, if they may have failed */
export const checkJobOf = ({ state, checks }) =>
  state === 'failed' && checks?.length ? [checks.at(-1)] : [];

/** @param {KnownFailures|null|undefined} known - What the project knows
 * @param {any} entry - Entry of the merge queue
 * @returns {Note[]} What is known about the checks that failed it */
export const notesOnEntry = (known, entry) => {
  const [job] = checkJobOf(entry);
  const own = known?.failures.filter(({ jobId }) => jobId === job) ?? [];
  return own.flatMap(failure => {
    const check = known?.checks.find(({ id }) => id === failure.check);
    return check ? noteOn(check, failure.tests, own.length > 1) : [];
  });
};
