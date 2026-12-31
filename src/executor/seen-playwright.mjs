/** Reads what the `list`, `line` and `dot` reporters of Playwright print on
 * stdout: how many tests there are and, at the end, how many went which way with
 * the failed ones by name. Only `list` has a line with a time for each test. */

import { DAY_MS } from '#core/constants.mjs';

import { SLOW_MS } from './check-evidence.mjs';
import {
  alone,
  LINES_MAX,
  numberOf,
  ranNames,
  readError,
  requireProof,
} from './seen-node.mjs';

/** @import { Failed, Failure, Ran, Read } from './seen-node.mjs' */
/** `after` is the title of the failed test whose error follows, if one does.
 * @typedef {{title:string,mark:string,ms:number,after?:string}} Slow */
/** `places` has a bit for each number before a test, as there can be many, and
 * `printed` counts them. `names` has a number for each name, `ran` each title
 * that passed or failed once, and `marks` which of both it did.
 * `wasSlow` says that the name of the last slow test can go on. Of the totals, `list`
 * still lacks `owed` names.
 * @typedef {{started:number,places:number[],printed:number,last:number,names:number[],ran:Ran,marks:Map<string,number>,slow:Slow[],wasSlow:boolean,failure?:Failure,folders:Set<string>,totals:Map<string,number>,failed:string[],flaky:string[],list:string[],owed:number}} Run */

const STARTED = /^Running (\d+) tests? using \d+ workers?(?:, |$)/;
const ITEM = /^ {2}([✓✘-]) {2} *(\d+) (.+)$/;
/** Inside of a title it can be the real start of the line: a test printed what
 * stands before it, without a line end. */
const SIGN = / {2}[✓✘-] {2} *\d+ /;
const RESULT = /^(.*?)( \(retry #\d+\))?(?: \((\d+(?:\.\d+)?)(ms|[smhd])\))?$/;
const UNITS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: DAY_MS };
/** A skipped test has a mark of neither. */
const PASSED = 1;
const FAILED = 2;
const MARKS = new Map([
  ['✓', PASSED],
  ['✘', FAILED],
]);
/** Between the tests and the totals, if a file took over five minutes. */
const HINT =
  /^ {2}(?:Slow test file: |Consider running tests from slow files in parallel)/;
/** A failed test, with its error below. */
const HEADER = /^ {2}\d+\) (.+)$/;
/** The totals, in this order, and only the last one has a time. A test that was
 * interrupted is none of them, so that there is nothing to say. */
const TOTALS = ['failed', 'flaky', 'skipped', 'did not run', 'passed'];
const TOTAL =
  /^ {2}(\d+) (?:(failed|flaky|skipped|did not run)|(passed) \(\d+(?:\.\d+)?(?:ms|[smhd])\))$/;
const LISTED = /^ {4}(\S.*?) ─*$/;
/** The `github` reporter says the totals again. */
const AFTER = /^(?:$|::notice title=🎭 Playwright Run Summary::)/u;
const LABEL = /^\[(.+?)\] › (?=.)/;
const TITLE = /^(.+?):\d+:\d+ › (.+)$/;

/** @param {string} title - As the reporters print it, with the project in front if it has a name
 * @returns {{file:string,path:string}|undefined} File, and the project with the whole name */
function testOf(title) {
  const [prefix = '', label] = LABEL.exec(title) ?? [];
  const inProject = TITLE.exec(title.slice(prefix.length));
  // Without a project, a file can start like one.
  const [, file, name] = inProject ?? TITLE.exec(title) ?? [];
  if (!file) {
    return;
  }
  return { file, path: inProject && label ? `[${label}] ${name}` : name };
}

/** @param {number[]} names - A number for each test that ran
 * @param {Iterable<string>} titles - Of some of them
 * @returns {Map<string,number>} How many tests have each title */
function countNames(names, titles) {
  const numbers = new Map(Array.from(titles, title => [numberOf(title), 0]));
  for (const number of names) {
    const count = numbers.get(number);
    if (count !== undefined) {
      numbers.set(number, count + 1);
    }
  }
  return new Map(
    Array.from(titles, title => [title, numbers.get(numberOf(title)) ?? 0])
  );
}

/** Keep that a test passed or failed. A line without a time has a title that
 * goes on in the next one, so no digest comes of this run.
 * @param {Run} run - What came before
 * @param {{mark:string,title:string,timed:boolean}} line - Of a test */
function note({ ran, marks }, { mark, title, timed }) {
  const bit = MARKS.get(mark);
  if (!bit) {
    return;
  }
  const own = alone(title);
  const before = marks.get(own);
  if (!timed) {
    ran.doubt();
  }
  if (before === undefined) {
    ran.add(own);
  }
  if (ran.names()) {
    marks.set(own, Number(before) | bit);
  }
}

/** @param {Run} run - What came before
 * @param {string[]} item - Mark, place and title with what follows it */
function addItem(run, [mark, place, text]) {
  const { places, names, slow } = run;
  const [, title = '', again, time, unit = 'ms'] = RESULT.exec(text) ?? [];
  const ms =
    Number(time ?? 0) * UNITS[/** @type {keyof typeof UNITS} */ (unit)];
  requireProof(!SIGN.test(text));
  const at = Number(place);
  const bit = 1 << (at & 31);
  requireProof(!((places[at >>> 5] ?? 0) & bit) && ms <= DAY_MS);
  places[at >>> 5] = (places[at >>> 5] ?? 0) | bit;
  run.printed++;
  run.last = Math.max(run.last, at);
  if (!again) {
    names.push(numberOf(title));
  }
  note(run, { mark, title, timed: time !== undefined });
  if (ms > SLOW_MS) {
    slow.push({ title, mark, ms });
    requireProof(slow.length <= LINES_MAX);
  }
}

/** @param {Run} run - What came before
 * @param {string} line - From the first total on
 * @param {boolean} whole - Whether it is all of it */
function readTotals(run, line, whole) {
  const { totals } = run;
  if (run.owed) {
    const [, title] = LISTED.exec(line) ?? [];
    requireProof(title && whole && !title.includes('\uFFFD'));
    run.list.push(title);
    run.owed--;
    return;
  }
  const [, count, kind, passed] = TOTAL.exec(line) ?? [];
  if (!count) {
    requireProof(AFTER.test(line));
    return;
  }
  const name = kind ?? passed;
  const place = TOTALS.indexOf(name);
  requireProof([...totals.keys()].every(key => TOTALS.indexOf(key) < place));
  totals.set(name, Number(count));
  if (name === 'failed' || name === 'flaky') {
    run.owed = Number(count);
    requireProof(run.owed <= LINES_MAX);
    run.list = run[name];
  }
}

/** @param {Run} run - What came before
 * @param {string} line - Next line, before the totals
 * @param {boolean} whole - Whether it is all of it */
function readTests(run, line, whole) {
  const [, count] = STARTED.exec(line) ?? [];
  if (count) {
    requireProof(!run.started);
    run.started = Number(count);
    return;
  }
  const item = ITEM.exec(line);
  if (item) {
    requireProof(whole && !line.includes('\uFFFD'));
    const { length } = run.slow;
    addItem(run, item.slice(1));
    run.wasSlow = run.slow.length > length;
    return;
  }
  const [, header] = HEADER.exec(line) ?? [];
  const file = header && testOf(header)?.file;
  if (file) {
    run.failure = { line: '', file, folders: run.folders };
  } else {
    readError(run.failure, line);
  }
}

/** Only a whole line of the reporter can follow a test, maybe after empty ones.
 * Else its name goes on there, or a test printed something, and nobody can tell
 * which.
 * @param {Run} run - What came before, a slow test last
 * @param {string} line - Next line that is not empty */
function checkNext({ slow }, line) {
  const [, , , next = ''] = ITEM.exec(line) ?? [];
  const [, after = ''] = HEADER.exec(line) ?? [];
  const last = slow.at(-1);
  if (last && testOf(after)) {
    last.after = after;
  } else if (!testOf(next) && !TOTAL.test(line)) {
    slow.pop();
  }
}

/** @param {Run} run - What came before
 * @param {string} line - Next line, or its start
 * @param {boolean} whole - Whether it is all of it */
function readLine(run, line, whole) {
  if (run.wasSlow && line && !HINT.test(line)) {
    run.wasSlow = false;
    checkNext(run, line);
  }
  if (run.totals.size || TOTAL.test(line)) {
    readTotals(run, line, whole);
  } else {
    readTests(run, line, whole);
  }
}

/** Whatever does not add up is no result.
 * @param {Run} run - All of it
 * @returns {Read} The tests to tell about */
function agreed({ started, owed, totals, printed, names, slow, ...run }) {
  const { failed, flaky } = run;
  /** @type {(name:string)=>number} */
  const total = name => totals.get(name) ?? 0;
  const sum = [...totals.values()].reduce((all, count) => all + count, 0);
  requireProof(owed === 0 && sum === started);
  const titles = new Set([...failed, ...flaky, ...slow.map(own => own.title)]);
  const counts = countNames(names, titles);
  /** Two projects without a name print their tests alike.
   * @param {string} title - Of a test
   * @returns {boolean} Whether more than one test has it */
  const isShared = title => Number(counts.get(title)) > 1;
  if (printed) {
    // Else a line is missing or invented, maybe that of a slow test.
    requireProof(printed === run.last);
    requireProof(names.length <= sum);
    requireProof(names.length >= sum - total('did not run'));
    requireProof(failed.every(title => counts.get(title)));
  } else {
    // These reporters print no times, so there is nothing to tell.
    requireProof(failed.length);
  }
  const troubled = new Set([...failed, ...flaky]);
  /** @param {Slow} test - Slow test
   * @returns {boolean} Whether what follows it is a test of the list at the end */
  const isWhole = ({ after }) =>
    after === undefined || [...troubled].some(title => after.startsWith(title));
  const folders = [...run.folders];
  /** @param {string} title - Of a test
   * @param {number} ms - Its time
   * @returns {Failed} It, for people */
  const shown = (title, ms) => ({
    file: '',
    path: '',
    ...testOf(title),
    ms,
    folders,
  });
  // Playwright also counts a test as flaky that failed and was then skipped, so
  // only one with a line for both is named.
  const mended = flaky.filter(
    title => run.marks.get(title) === (PASSED | FAILED) && !isShared(title)
  );
  return {
    ran: sum - total('skipped') - total('did not run'),
    // A part of the sum.
    flaky: total('flaky'),
    mended: mended.map(title => shown(title, 0)),
    // Without a line for each test, nothing tells which ran.
    names: printed ? run.ran.names() : undefined,
    untimed: !printed,
    failed: failed.map(title => {
      const times = slow.filter(own => own.title === title);
      const test = shown(title, Math.max(0, ...times.map(own => own.ms)));
      return { ...test, ...(isShared(title) && { shared: true }) };
    }),
    slow: slow
      .filter(
        test =>
          test.mark === '✓' &&
          !troubled.has(test.title) &&
          counts.get(test.title) === 1 &&
          isWhole(test)
      )
      .map(({ title, ms }) => shown(title, ms)),
  };
}

/** @returns {{line:(line:string,whole:boolean)=>void,result:()=>Read}}
 * Takes each line of stdout, or its start if it is too long. Both throw if there is nothing to say */
export function playwrightReader() {
  /** @type {Run} */
  const run = {
    started: 0,
    places: [],
    printed: 0,
    last: 0,
    names: [],
    ran: ranNames(),
    marks: new Map(),
    slow: [],
    wasSlow: false,
    folders: new Set(),
    totals: new Map(),
    failed: [],
    flaky: [],
    list: [],
    owed: 0,
  };
  return {
    /** @param {string} line - Next line, or its start
     * @param {boolean} whole - Whether it is all of it */
    line: (line, whole) => {
      readLine(run, line, whole);
    },
    /** @returns {Read} The tests to tell about */
    result: () => agreed(run),
  };
}
