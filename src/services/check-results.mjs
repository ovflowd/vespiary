/** What a report of check runs says about each step, for the history. */

import { hash } from 'node:crypto';
import { posix } from 'node:path';

import { shellJoin } from '#core/shell.mjs';
import {
  evidenceOf,
  failuresOf,
  judgeTests,
  passedTests,
} from '#executor/check-report.mjs';
import { fingerprintsOf, unrun } from '#git/queue/fingerprints.mjs';

/** @import { CheckRun, Tests } from '#executor/check-report.mjs' */
/** @import { Seen } from '#executor/check-evidence.mjs' */
/** @import { FailureKind, Job } from './types.d.ts' */
/** @typedef {'passed'|'failed'|'flaky'} Result */
/** Names are as their repository or node wrote them until they are stored.
 * `shared` is only there for a failed test of what a runner printed.
 * @typedef {{test:string,name:string,folder:string,result:Result,durationMs:number|null,shared?:boolean}} TestResult */
/** @typedef {{item:string,kind:'local'|'github',name:string,result:Result|'unclear',durationMs:number|null,failures:number|null,tests:TestResult[],passed?:(test:string)=>boolean,seen?:true,printed?:Seen}} StepResult `passed` is there if a report says which tests ran, `seen` if no report but the output of the runner names the tests, which `printed` then is */

/** Tests kept of one run of a step. */
const TESTS_MAX = 20;
/** Characters of a command after which no further argument is kept. */
const COMMAND_MAX = 2000;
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

/** @param {string} file - Of a test
 * @returns {string} Its folder, empty for the top one */
const folderOf = file => {
  const folder = posix.dirname(file);
  return folder === '.' ? '' : folder;
};

/** Without times, a run says as little about them as one that nothing could read.
 * @param {Seen} seen - What a run without a report printed
 * @returns {{failures:number|null,tests:TestResult[],seen:true,printed:Seen}} As `notable` gives it */
const notableSeen = seen => {
  const { failed, flaky, untimed, tests } = seen;
  return {
    seen: true,
    printed: seen,
    failures: untimed ? null : failed + flaky,
    tests: tests
      .slice(0, TESTS_MAX)
      .map(({ id, name, file, result, durationMs = null, shared }) => ({
        test: id,
        name,
        folder: folderOf(file),
        result,
        durationMs,
        ...(shared && { shared }),
      })),
  };
};

/** The tests worth a row: failed, then flaky, then slow ones.
 * @param {CheckRun[]} attempts - One run of a step, with its retry
 * @param {boolean} flaky - Whether the retry passed
 * @returns {{failures:number|null,tests:TestResult[],seen?:true}} At most 20, and how many failed, if a report says so */
function notable([first, retry], flaky) {
  if (first.seen && !retry) {
    return notableSeen(first.seen);
  }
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
        tests.set(id, {
          test: id,
          name,
          folder: folderOf(file),
          result,
          durationMs: times.get(id) ?? null,
        });
      }
    }
  };
  add(failed.toSorted(byId), 'failed');
  add(passed.toSorted(byId), 'flaky');
  add(slow, 'passed');
  // A green run without a report has no failure, but its times are unknown too.
  const known = evidenceOf(first) !== undefined;
  return {
    failures: known ? failed.length + passed.length : null,
    tests: [...tests.values()],
  };
}

/** @param {CheckRun[]} attempts - One run of a step, with its retry
 * @returns {StepResult['passed']} Whether a test passed in all of them, if each has a report */
function passedIn(attempts) {
  const reports = attempts.flatMap(run => {
    const report = evidenceOf(run);
    return report ? [passedTests(report)] : [];
  });
  return reports.length === attempts.length
    ? test => reports.every(passed => passed(test))
    : undefined;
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

/** A name shows 300 characters. Masking a long one takes seconds, and a cut
 * inside an argument can leave a part of a secret that nothing recognizes.
 * @param {string[]} command - Check of the project
 * @returns {string[]} Whole arguments, more than a name shows */
function shownPart(command) {
  let length = 0;
  const end = command.findIndex(word => (length += word.length) > COMMAND_MAX);
  return end === -1 ? command : command.slice(0, end + 1);
}

/** Something ran, and nobody knows how it went. That is no run and no pass, but
 * a step that often ends so must not look healthy.
 * @param {string[]} command - Check of the project
 * @returns {StepResult} What to keep of it */
export const unclearStep = command => ({
  item: localItem(command),
  kind: 'local',
  name: shellJoin(shownPart(command)),
  result: 'unclear',
  durationMs: null,
  failures: null,
  tests: [],
});

/** One run of a step, with its retry. A failure is a flake only if the retry
 * ended well with the same tests, which the node or the queue compared: without
 * a test it can end well and prove nothing. The mark of a single test stays.
 * @param {string[]} command - Check of the project
 * @param {CheckRun[]} attempts - What was measured
 * @returns {StepResult} How it went */
function measured(command, attempts) {
  const [first, retry] = attempts;
  if (!first || attempts.length > 2 || !attempts.every(isResult)) {
    return unclearStep(command);
  }
  const compared = retry?.state === 'flaky';
  const well = (retry ?? first).code === 0;
  const lost = attempts.some(run => run.state === 'blocked');
  /** @type {Result} */
  let result = 'failed';
  if (well && !lost && first.code === 0) {
    result = 'passed';
  } else if (well && !lost && compared) {
    result = 'flaky';
  }
  return {
    ...unclearStep(command),
    result,
    durationMs: first.durationMs,
    ...notable(attempts, compared),
    passed: passedIn(attempts),
  };
}

/** @param {CheckRun[]} runs - Validated report of an author's job
 * @param {(run:CheckRun)=>string[]|undefined} commandOf - The step a run is
 * about, from what the primary knows, or nothing for one it does not know
 * @returns {StepResult[]} One result for each step that the report is about */
export function resultsOf(runs, commandOf) {
  const rounds = Map.groupBy(
    runs,
    ({ index, gateRound = 0 }) => `${index} ${gateRound}`
  );
  const results = [...rounds.values()].flatMap(attempts => {
    const command = commandOf(attempts[0]);
    return command ? [measured(command, attempts)] : [];
  });
  return worstOf(results);
}

/** How a check job of the queue ended.
 * @typedef {{evidence:unknown,runs:CheckRun[]|undefined,tested?:unknown,verdicts?:unknown}} Report What the node measured, what of it is valid, the commit it names, and its verdict on each check, by which the queue decides */

/** The verdict that the queue goes by comes first, and what was measured only
 * confirms it: a step without both, or where they differ, is unclear. So is one
 * that could not start, unless it was a change that broke its start.
 * @param {string|undefined} verdict - Of the node, as the queue reads it
 * @param {CheckRun[]} attempts - What was measured
 * @param {StepResult} step - What that alone says
 * @param {boolean} landed - Whether the commit is on the branch
 * @returns {StepResult['result']} How the step went */
function agreed(verdict, attempts, step, landed) {
  const code = attempts.at(-1)?.code;
  if (!verdict || typeof code !== 'number') {
    return 'unclear';
  }
  if (unrun(verdict)) {
    return code !== 0 && !landed ? 'failed' : 'unclear';
  }
  return (verdict === 'ok') === (code === 0) ? step.result : 'unclear';
}

/** The queue asked for these commands. Of a run only its position counts, and a
 * run that names another command is none of them.
 * @param {string[][]} checks - Checks of the job
 * @param {CheckRun[]} runs - What its node measured
 * @returns {{command:string[],attempts:CheckRun[],step:StepResult}[]} What that says about each of them */
function measuredChecks(checks, runs) {
  const byIndex = Map.groupBy(runs, run => run.index);
  return checks.map((command, index) => {
    const all = byIndex.get(index) ?? [];
    const id = localItem(command);
    const own = all.every(run => (run.commandId ?? id) === id);
    const attempts = own ? all : [];
    return { command, attempts, step: measured(command, attempts) };
  });
}

/** @param {Job} job - Check job, whose node says it ran them all
 * @param {Report} report - What the node sent. It has to be about the same commit
 * @param {boolean} landed - Whether the commit is on the branch
 * @returns {StepResult[]} One result for each step */
export function queueResults(
  { baseRef, metadata },
  { runs = [], tested, verdicts },
  landed
) {
  /** @type {string[][]} */
  const checks = metadata.checks;
  const about = tested === baseRef;
  const told = about ? fingerprintsOf(verdicts, checks.length) : undefined;
  const all = measuredChecks(checks, about ? runs : []);
  return worstOf(
    all.map(({ command, attempts, step }, index) => {
      const result = agreed(told?.[index], attempts, step, landed);
      return result === 'unclear' ? unclearStep(command) : { ...step, result };
    })
  );
}

/** What fails on the target too was not stopped by the step. The node's own word
 * for that is not enough: the target's result, which the queue gave it, has to
 * have the same failures.
 * @param {Job} job - Check job
 * @param {CheckRun[]} [runs] - What its node measured
 * @returns {Set<string>} Steps with nothing but failures that the target has */
export function knownSteps({ metadata }, runs = []) {
  /** @type {CheckRun[]} */
  const target = metadata.comparison?.targetRuns ?? [];
  const red = measuredChecks(metadata.checks, runs).flatMap(
    ({ command, attempts, step }, index) => {
      if (step.result === 'passed') {
        return [];
      }
      const base = evidenceOf(target.find(run => run.index === index));
      const own = evidenceOf(attempts.at(-1));
      const known =
        step.result === 'failed' && judgeTests(base, own).state === 'inherited';
      return [{ item: localItem(command), known }];
    }
  );
  // A project can list a command twice.
  const fresh = new Set(red.filter(one => !one.known).map(one => one.item));
  return new Set(red.map(one => one.item)).difference(fresh);
}

/** What can fail a command that has no fault.
 * @type {Set<FailureKind|undefined>} */
const RAN_OUT = new Set(['disk', 'memory', 'tasks']);

/** A check job that did not succeed proves only the failures it names. The reason
 * it gives is the word of its node, also that no check had begun, so a step
 * without a result is unclear. One such row too many does no harm, as a pass
 * after it is newer.
 * @param {Job} job - Check job
 * @param {CheckRun[]} runs - What it still said
 * @param {FailureKind|undefined} kind - What ended it, as it says
 * @returns {StepResult[]} Its failures and what is unclear. Passes prove nothing
 * and are left out, unless all passed: then something else is wrong */
export function brokenOff({ metadata }, runs, kind) {
  const all = measuredChecks(metadata.checks, runs);
  const open = all.filter(
    ({ step }) => step.result === 'failed' || step.result === 'unclear'
  );
  return worstOf(
    (open.length ? open : all).map(({ command, step }) =>
      step.result === 'failed' && !RAN_OUT.has(kind)
        ? step
        : unclearStep(command)
    )
  );
}
