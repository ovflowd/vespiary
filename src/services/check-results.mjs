/** What a report of check runs says about each step, for the history. */

import { hash } from 'node:crypto';
import { posix } from 'node:path';

import { shellJoin } from '#core/shell.mjs';
import { evidenceOf, failuresOf } from '#executor/check-report.mjs';

/** @import { CheckRun, Tests } from '#executor/check-report.mjs' */
/** @import { FailureKind, Job } from './types.d.ts' */
/** @typedef {'passed'|'failed'|'flaky'} Result */
/** Names are as their repository or node wrote them until they are stored.
 * @typedef {{test:string,name:string,folder:string,result:Result,durationMs:number|null}} TestResult */
/** @typedef {{item:string,kind:'local'|'github',name:string,result:Result|'unclear',durationMs:number|null,failures:number|null,tests:TestResult[]}} StepResult */

/** Tests kept of one run of a step. */
const TESTS_MAX = 20;
/** The worse one counts where a step has several results. */
const RANK = { passed: 0, unclear: 1, flaky: 2, failed: 3 };

/** @param {unknown} value - What names a step
 * @returns {string} Its id, as short as an index needs it */
const idOf = value => hash('sha256', JSON.stringify(value));

/** The same id as the runner gives a command.
 * @param {string[]} command - Check of the project
 * @returns {string} Id of the step */
export const localItem = command => idOf(command);

/** A step is what the record of a red one is about.
 * @param {number} workflowId - Workflow
 * @param {string} job - Name of its job
 * @returns {string} Id of the step */
export const githubItem = (workflowId, job) => idOf([workflowId, job]);

/** Only a command that ran to its own end says something about the step. One
 * that was cancelled, ran out of time or lost its machine does not, and neither
 * do the exit codes of a shell that could not start it (126, 127) or saw a
 * signal end it (128 and the signal).
 * @param {CheckRun} run - One attempt
 * @returns {boolean} Whether it is a result */
const isResult = ({ reason, code }) =>
  reason === 'exit' && code !== null && (code < 126 || code > 165);

/** @param {CheckRun} run - One attempt
 * @returns {Tests} Its failed tests, as far as its report names them */
const failedTests = run => {
  const evidence = run.code === 0 ? undefined : evidenceOf(run);
  return evidence ? failuresOf(evidence) : [];
};

/** @param {{id:string}} a - Test
 * @param {{id:string}} b - Test
 * @returns {number} An order that no other failure changes */
const byId = (a, b) => (a.id < b.id ? -1 : Number(a.id > b.id));

/** The tests worth a row: failed, then flaky, then slow ones.
 * @param {CheckRun[]} attempts - One run of a step, with its retry
 * @param {boolean} flaky - Whether the retry passed
 * @returns {{failures:number|null,tests:TestResult[]}} At most 20, and how many failed */
function notable([first, retry], flaky) {
  const before = failedTests(first);
  const after = retry ? failedTests(retry) : before;
  const failed = after.length > 0 || flaky ? after : before;
  const still = new Set(failed.map(test => test.id));
  const passed = flaky ? before.filter(test => !still.has(test.id)) : [];
  const slow = [...(first.slow ?? []), ...(retry?.slow ?? [])];
  const times = new Map(slow.map(test => [test.id, test.durationMs]));
  /** @type {Map<string,TestResult>} */
  const tests = new Map();
  /** @param {{id:string,file:string,name:string}[]} list - Tests
   * @param {Result} result - How they went */
  const add = (list, result) => {
    for (const { id, file, name } of list) {
      if (tests.size >= TESTS_MAX) {
        return;
      }
      if (!tests.has(id)) {
        const folder = posix.dirname(file);
        tests.set(id, {
          test: id,
          name,
          folder: folder === '.' ? '' : folder,
          result,
          durationMs: times.get(id) ?? null,
        });
      }
    }
  };
  add(failed.toSorted(byId), 'failed');
  add(passed.toSorted(byId), 'flaky');
  add(slow, 'passed');
  const known = first.code === 0 || evidenceOf(first) !== undefined;
  return {
    failures: known ? failed.length + passed.length : null,
    tests: [...tests.values()],
  };
}

/** @param {StepResult[]} results - Results of one run
 * @returns {StepResult[]} One for each step, the worst and of those the last */
export function worstOf(results) {
  /** @type {Map<string,StepResult>} */
  const steps = new Map();
  for (const result of results) {
    const known = steps.get(result.item);
    if (!known || RANK[result.result] >= RANK[known.result]) {
      steps.set(result.item, result);
    }
  }
  return [...steps.values()];
}

/** Something ran, and nobody knows how it went. That is no run and no pass, but
 * a step that often ends so must not look healthy.
 * @param {string[]} command - Check of the project
 * @returns {StepResult} What to keep of it */
export const unclearStep = command => ({
  item: localItem(command),
  kind: 'local',
  name: shellJoin(command),
  result: 'unclear',
  durationMs: null,
  failures: null,
  tests: [],
});

/** @param {CheckRun[]} runs - Validated report of one job
 * @param {(run:CheckRun)=>string[]|undefined} commandOf - The step a run is
 * about, from what the primary knows, or nothing for one it does not know
 * @returns {StepResult[]} One result for each step that the report is about */
export function resultsOf(runs, commandOf) {
  const rounds = Map.groupBy(
    runs,
    ({ index, gateRound = 0 }) => `${index} ${gateRound}`
  );
  const results = [...rounds.values()].flatMap(attempts => {
    const [first, retry] = attempts;
    const command = commandOf(first);
    if (!command) {
      return [];
    }
    if (attempts.length > 2 || !attempts.every(isResult)) {
      return [unclearStep(command)];
    }
    const flaky = retry?.state === 'flaky' && first.code !== 0;
    const passed = (retry ?? first).code === 0;
    /** @type {StepResult} */
    const step = {
      item: localItem(command),
      kind: 'local',
      name: shellJoin(command),
      result: passed ? 'passed' : 'failed',
      durationMs: first.durationMs,
      ...notable(attempts, flaky),
    };
    return [flaky ? { ...step, result: /** @type {const} */ ('flaky') } : step];
  });
  return worstOf(results);
}

/** How a check job of the queue ended.
 * @typedef {{evidence:unknown,runs:CheckRun[]|undefined,tested?:unknown}} Report What the node sent, what of it is valid, and the commit it names */

/** The queue asked for these commands on this commit. Of the report only the
 * position of a run counts, and it has to be about the same commit. What the
 * report leaves out or nobody can read is unclear, as it may hide a failure.
 * @param {Job} job - Check job, whose node says it ran them all
 * @param {Report} report - What the node sent
 * @returns {StepResult[]} One result for each step, none from an older node
 * that measures nothing */
export function queueResults(
  { baseRef, metadata },
  { evidence, runs, tested }
) {
  /** @type {string[][]} */
  const checks = metadata.checks;
  if (evidence === undefined || evidence === null) {
    return [];
  }
  const own = tested === baseRef ? (runs ?? []) : [];
  const known = resultsOf(own, ({ index, commandId }) => {
    const command = checks[index];
    return command && (!commandId || commandId === localItem(command))
      ? command
      : undefined;
  });
  const told = new Set(known.map(step => step.item));
  const missing = checks.filter(command => !told.has(localItem(command)));
  return worstOf([...known, ...missing.map(unclearStep)]);
}

/** Ends that come before the first check, so no check can have failed.
 * @type {Set<FailureKind|undefined>} */
const NOT_STARTED = new Set([
  'setup',
  'start',
  'git',
  'git-credentials',
  'refused',
  'sandbox',
]);

/** Out of memory, out of time or without its node, a check job says nothing
 * certain about the steps that it began.
 * @param {Job} job - Check job
 * @param {CheckRun[]} runs - What it still said
 * @param {FailureKind|undefined} kind - What ended it
 * @returns {StepResult[]} The steps it may have failed in */
export function brokenOff({ metadata }, runs, kind) {
  /** @type {string[][]} */
  const checks = metadata.checks;
  if (!runs.length) {
    return NOT_STARTED.has(kind) ? [] : worstOf(checks.map(unclearStep));
  }
  const began = runs.filter(run => run.code !== 0 || run.reason !== 'exit');
  return worstOf(
    began.flatMap(({ index }) =>
      checks[index] ? [unclearStep(checks[index])] : []
    )
  );
}
