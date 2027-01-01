/** Reads what the default reporter of Vitest prints if it is not on a terminal:
 * on stdout a line for each file, with its slow tests or, if one failed, all of
 * them below, and the totals. The failed tests with their whole names are on
 * stderr. Neither stream is believed without the other. */

import { DAY_MS } from '#core/constants.mjs';

import { SLOW_MS } from './check-evidence.mjs';
import {
  alone,
  DEPTH_MAX,
  LINE_MAX,
  LINES_MAX,
  numberOf,
  PATH_MAX,
  requireProof,
} from './seen-node.mjs';

/** @import { Failed, Read } from './seen-node.mjs' */
/** `label` is the project of Vitest that a file belongs to, if it has a name.
 * @typedef {{label:string,file:string}} Place */
/** `path` is missing if the suites around it were not printed, as before Vitest 5.
 * @typedef {Place & {name:string,path?:string,ms:number}} Result */
/** `after` is the file whose test printed the next line, if it is there.
 * @typedef {Result & {after?:string}} Slow */
/** `all` says that every test of the file is in it.
 * @typedef {{name:string,all:boolean}} Suite */
/** `suites` are those around the next line, `leaves` the tests listed so far.
 * @typedef {Place & {tests:number,failed:number,ms:number,suites:Suite[],leaves:number}} File */
/** @typedef {{files:number,red:number,tests:number,failed:number,skipped:number,todo:number}} Counts */
/** @typedef {Record<string,number>} Totals */
/** `file` is the one that the next line can belong to, `files` has a number for each,
 * `wasSlow` says that the name of the last slow test can go on, `announced` and
 * `fails` are from stderr.
 * @typedef {{root:string,version:number,sum:Counts,file?:File,files:number[],red:Result[],slow:Slow[],wasSlow:boolean,labels:boolean,coverage:boolean,totals:Record<string,Totals>,ended:boolean,announced:number,fails:Set<string>}} Run */

/** What older versions print, nobody has looked at. */
const BANNER = /^ RUN {2}v([4-9]|\d\d)\.\d+\.\d+\S* (\S.*)$/;
const FILE =
  /^ [✓❯↓□] (.+) \((\d+) tests?(?: \| (\d+) failed)?(?: \| (\d+) skipped)?(?: \| (\d+) todo)?\)(?: (\d+)ms)?$/;
/** Inside of a name it can be the real start of the line: a test printed what stands
 * before it, without a line end. */
const SIGN = /[✓×❯↓□] /;
const ITEM = /^( {3,})([✓×❯↓□·]) (.*)$/;
const SUITE = /^(.*) \((\d+)\)$/;
const RESULT = /^(.*?)(?: (\d+)ms)?(?: \(retry x\d+\))?(?: \(repeat x\d+\))?$/;
/** With colors, the name of a project stands between spaces. */
const PLACE = /^(?:\|(.+?)\| | (.+?) {2})?(.+)$/;
const TOTAL = /^ *(Test Files|Tests) {2}(.+) \((\d+)\)$/;
const PART = /^(\d+) (failed|passed|expected fail|skipped|todo)$/;
/** What else stands between the totals. */
const BETWEEN = /^ *(?:Type Errors {2}no errors|Start at {2}[\d:]+)$/;
const LAST = /^ *Duration {2}\d/;
/** What Vitest itself can still say after them. */
const AFTER =
  /^(?:| *Isolate {2}\d+ workers spawned .*| {13}(?:at least )?~\S+ faster with isolate: false .*|(?:JSON|JUNIT) report written to .+)$/;
/** Vitest's own report of the coverage: its header, then the table and the
 * summary of it. */
const COVERAGE = /^ % Coverage report from (?:v8|istanbul)$/;
const OF_COVERAGE =
  /^(?:|-+(?:\|-+)+|File +\| % Stmts \| % Branch \| % Funcs \| % Lines \| Uncovered Line #s *|[^|]*(?:\| *\d+(?:\.\d+)? ){4}\|[\d ,.-]*|=+(?: Coverage summary =+)?|(?:Statements|Branches|Functions|Lines) +: (?:\d+(?:\.\d+)?|Unknown)% \( \d+\/\d+ \)(?:, \d+ ignored)?)$/;
/** What can follow a test, maybe after empty lines. Else its name goes on there. */
const NEXT =
  /^(?: {3,}(?:[✓×❯·] .*(?:ms|\)|\]|used)|[↓□] .*)| {2}Snapshots {2}\d+ .*)$/;
/** So does the output of a test, which names its file. */
const SAID = /^std(?:out|err) \| (.+?)(?: > .*)?$/;
const FAILED_TESTS = /^⎯+ Failed Tests (\d+) ⎯+$/;
/** Of a file that cannot load, a hook or an error outside of the tests. */
const OTHER_ERRORS =
  /^(?:⎯+ (?:Failed Suites|Unhandled|Async Leaks|Source Errors)|ERROR: Coverage)/;
const FAIL = /^ FAIL {2}(.+)$/;
/** The runs of a test that is repeated, after its name. */
const ATTEMPTS =
  / \((?:\d+ times|initial run|\d+(?:st|nd|rd|th) (?:retry|repeat))(?:(?:, | in | of )(?:\d+ times|initial run|\d+(?:st|nd|rd|th) (?:retry|repeat)))*\)$/;

/** @param {string} text - File, maybe behind its project
 * @returns {Place} Both */
function placeOf(text) {
  const [, plain, colored, file = ''] = PLACE.exec(text) ?? [];
  return { label: plain ?? colored ?? '', file };
}

/** @param {string} line - Of the totals
 * @returns {{name:string,counts:Totals}|undefined} What it counts, if its sum is right */
function totalsOf(line) {
  const [, name, list, all] = TOTAL.exec(line) ?? [];
  if (!name) {
    return;
  }
  /** @type {Totals} */
  const counts = { all: Number(all) };
  let sum = 0;
  for (const part of list.split(' | ')) {
    const [, count, kind = ''] = PART.exec(part) ?? [];
    counts[kind] = Number(count);
    sum += counts[kind];
  }
  requireProof(sum === counts.all);
  return { name, counts };
}

/** @param {Result} test - Failed test of the tree
 * @returns {(texts:string[])=>string|undefined} Its whole name, if a failed test of the other stream, with and without its runs, is the same */
function matcher({ file, name, path }) {
  const start = `${file} > `;
  const whole = start + path;
  // Compared as a whole, which is much faster than `endsWith` for long names.
  const end = ` > ${name}`;
  return texts =>
    texts
      .find(text =>
        path === undefined
          ? text.startsWith(start) && text.slice(-end.length) === end
          : text === whole
      )
      ?.slice(start.length);
}

/** The tree says which test failed in which file, the other stream its whole
 * name. Each has to know all that the other one knows.
 * @param {Result[]} red - Failed tests of the tree
 * @param {Set<string>} fails - Lines of the other stream
 * @returns {Result[]} The tests with their names. Those that nobody can tell apart have one name */
function named(red, fails) {
  const lines = Array.from(fails, text => {
    const { label, file } = placeOf(text);
    const texts = [file, file.replace(ATTEMPTS, '')];
    return { label, texts, known: false };
  });
  const alike = Map.groupBy(red, ({ label, file, name, path }) =>
    JSON.stringify([label, file, path ?? null, name])
  );
  const tests = [...alike.values()].flatMap(own => {
    const names = new Set();
    const nameIn = matcher(own[0]);
    for (const line of lines) {
      const path = line.label === own[0].label ? nameIn(line.texts) : undefined;
      if (path !== undefined) {
        line.known = true;
        names.add(path);
      }
    }
    requireProof(names.size > 0 && names.size <= own.length);
    const paths = [...names];
    // Of several, nobody can say which took how long.
    return own.map((test, i) => ({
      ...test,
      path: paths.length === own.length ? paths[i] : paths[0],
      ms: own.length === 1 ? test.ms : 0,
    }));
  });
  requireProof(lines.every(line => line.known));
  return tests;
}

/** The tests of a file that failed are all listed, without a line between.
 * @param {Run} run - What came before */
function close(run) {
  const { file } = run;
  requireProof(!file?.failed || file.leaves === file.tests);
  run.file = undefined;
}

/** @param {Run} run - What came before
 * @param {string[]} found - Name and numbers of the next file */
function open(run, [text, ...numbers]) {
  close(run);
  requireProof(!SIGN.test(text));
  const { sum } = run;
  const place = placeOf(text);
  const [tests, failed, skipped, todo, ms] = numbers.map(n => Number(n ?? 0));
  sum.files++;
  run.files.push(numberOf(place.file));
  sum.red += Number(failed > 0);
  sum.tests += tests;
  sum.failed += failed;
  sum.skipped += skipped;
  sum.todo += todo;
  run.labels ||= place.label !== '';
  const [label, file] = [place.label, place.file].map(alone);
  run.file = { label, file, tests, failed, ms, suites: [], leaves: 0 };
}

/** Another program can print spaces in front of the line of a test. Then it looks
 * like one of the suite above, and nothing tells it apart. So only suites that
 * hold every test of the file are named, and "…" says that there can be more. No
 * other line proves this name, as the list on stderr does for a failed test.
 * @param {Suite[]} suites - Around the test, as far as they are printed
 * @param {{depth:number,version:number}} where - How many there seem to be, and the version, as 4 prints none
 * @param {string} name - Of the test
 * @returns {string|undefined} Name of a slow test, if there is a certain one */
function certainName(suites, { depth, version }, name) {
  if (suites.length !== depth && version !== 4) {
    return;
  }
  const other = suites.findIndex(({ all }) => !all);
  const sure = suites.slice(0, other === -1 ? suites.length : other);
  const gap = sure.length < depth ? ['…'] : [];
  // Before Vitest 5, two spaces stand before the time.
  const parts = [...sure.map(own => own.name), ...gap, name.trimEnd()];
  const path = parts.join(' > ');
  return path.length <= PATH_MAX && !SIGN.test(path) ? path : undefined;
}

/** @param {Run} run - What came before
 * @param {File} own - File that the line is below
 * @param {string[]} item - Indent, mark and title of a suite or a test */
function addItem({ version, red, slow }, own, [indent, mark, title]) {
  const depth = (indent.length - 3) / 2;
  requireProof(Number.isInteger(depth) && depth <= DEPTH_MAX);
  own.suites = own.suites.slice(0, depth);
  const known = own.suites.length === depth;
  const [, suite, count] = SUITE.exec(title) ?? [];
  if (suite !== undefined) {
    requireProof(known);
    own.suites.push({ name: suite, all: Number(count) === own.tests });
    return;
  }
  own.leaves++;
  if (!'×✓'.includes(mark)) {
    return;
  }
  const [, start = '', time] = RESULT.exec(title) ?? [];
  const ms = Number(time ?? 0);
  requireProof(ms <= DAY_MS && ms <= own.ms + 1);
  const { label, file } = own;
  if (mark === '×') {
    const names = [...own.suites.map(({ name }) => name), start];
    const length = names.reduce((all, name) => all + name.length + 3, 0);
    // Without a time, the name goes on in the next line. The other stream has
    // no whole line for one that is too long.
    requireProof(time && length <= LINE_MAX);
    const path = known ? names.join(' > ') : undefined;
    red.push({ label, file, name: alone(start), path, ms });
  } else if (ms > SLOW_MS) {
    const path = certainName(own.suites, { depth, version }, start);
    slow.push({ label, file, name: '', path, ms });
  }
  requireProof(red.length <= LINES_MAX && slow.length <= LINES_MAX);
}

/** @param {Run} run - What came before
 * @param {string} line - Next line of stdout
 * @returns {boolean} Whether it belongs to the totals */
function readTotals(run, line) {
  const { totals } = run;
  const total = totalsOf(line);
  if (total) {
    close(run);
    const { name, counts } = total;
    requireProof(
      !totals[name] && (name === 'Tests') === Boolean(totals['Test Files'])
    );
    totals[name] = counts;
  } else if (totals['Test Files']) {
    run.ended = LAST.test(line);
    requireProof(run.ended || BETWEEN.test(line));
  }
  return Boolean(totals['Test Files']);
}

/** @param {Run} run - What came before
 * @param {string} line - Next line of stdout, before the totals
 * @param {boolean} whole - Whether it is all of it */
function readTree(run, line, whole) {
  const found = FILE.exec(line);
  const item = run.file && !found ? ITEM.exec(line) : null;
  requireProof(!(found ?? item) || (whole && !line.includes('\uFFFD')));
  if (found) {
    open(run, found.slice(1));
  } else if (run.file && item) {
    const { length } = run.slow;
    addItem(run, run.file, item.slice(1));
    run.wasSlow = run.slow.length > length;
  } else {
    close(run);
  }
}

/** @param {Run} run - What came before, a slow test last
 * @param {string} line - Next line of stdout that is not empty */
function checkNext({ slow }, line) {
  const [, file] = SAID.exec(line) ?? [];
  const last = slow.at(-1);
  if (last && file) {
    last.after = alone(file);
  } else if (![NEXT, FILE, TOTAL].some(shape => shape.test(line))) {
    slow.pop();
  }
}

/** @param {Run} run - What came before
 * @param {string} line - Next line of stdout, or its start
 * @param {boolean} whole - Whether it is all of it */
function readLine(run, line, whole) {
  if (run.ended) {
    const starts = COVERAGE.test(line);
    const more = run.coverage && OF_COVERAGE.test(line);
    requireProof(starts || more || AFTER.test(line));
    run.coverage ||= starts;
    return;
  }
  if (run.wasSlow && line) {
    run.wasSlow = false;
    checkNext(run, line);
  }
  const [, version, folder] = BANNER.exec(line) ?? [];
  if (folder) {
    requireProof(!run.root);
    run.root = folder;
    run.version = Number(version);
  }
  requireProof(!FAILED_TESTS.test(line) && !OTHER_ERRORS.test(line));
  if (!readTotals(run, line)) {
    readTree(run, line, whole);
  }
}

/** @param {Run} run - What came before
 * @param {string} line - Next line of stderr, or its start. One that is cut or broken is like none of the tree */
function readFailures(run, line) {
  const { fails } = run;
  requireProof(!OTHER_ERRORS.test(line));
  const [, count] = FAILED_TESTS.exec(line) ?? [];
  if (count) {
    requireProof(!run.announced);
    run.announced = Number(count);
  }
  const [, text] = FAIL.exec(line) ?? [];
  if (text && run.announced) {
    fails.add(alone(text));
    requireProof(fails.size <= LINES_MAX);
  }
}

/** Whatever does not add up is no result.
 * @param {Run} run - All of it
 * @returns {Read} The tests to tell about */
function agreed({ root, ended, totals, sum, red, slow, fails, ...run }) {
  const { 'Test Files': files, Tests: tests } = totals;
  requireProof(root && ended);
  requireProof(files.all === sum.files && (files.failed ?? 0) === sum.red);
  requireProof(tests.all === sum.tests);
  for (const kind of /** @type {const} */ (['failed', 'skipped', 'todo'])) {
    requireProof((tests[kind] ?? 0) === sum[kind]);
  }
  requireProof(red.length === sum.failed && run.announced === sum.failed);
  // A project can have a folder of its own, which is not printed. Then the
  // file is only a part of the name, as Vitest has it.
  const { labels } = run;
  const folders = labels ? [] : [root];
  const next = new Set(slow.map(({ after = '' }) => numberOf(after)));
  const known = new Set(run.files.filter(number => next.has(number)));
  const certain = slow.filter(
    ({ after }) => after === undefined || known.has(numberOf(after))
  );
  /** @param {Result} test - One of the tree
   * @returns {Failed} It, for people */
  const shown = ({ label, file, path, ms }) => ({
    path: labels && path ? `${label && `[${label}] `}${file} > ${path}` : path,
    ms,
    file,
    folders,
  });
  return {
    ran: sum.tests - sum.skipped - sum.todo,
    failed: named(red, fails).map(shown),
    slow: certain.map(shown),
  };
}

/** @returns {{line:(line:string,whole:boolean)=>void,error:(line:string)=>void,result:()=>Read}}
 * Takes each line of the two streams, or its start if it is too long. All throw if there is nothing to say */
export function vitestReader() {
  /** @type {Run} */
  const run = {
    root: '',
    version: 0,
    sum: { files: 0, red: 0, tests: 0, failed: 0, skipped: 0, todo: 0 },
    files: [],
    red: [],
    slow: [],
    wasSlow: false,
    labels: false,
    coverage: false,
    totals: {},
    ended: false,
    announced: 0,
    fails: new Set(),
  };
  return {
    /** @param {string} line - Of stdout
     * @param {boolean} whole - Whether it is all of it */
    line: (line, whole) => {
      readLine(run, line, whole);
    },
    /** @param {string} line - Of stderr */
    error: line => {
      readFailures(run, line);
    },
    /** @returns {Read} The tests to tell about */
    result: () => agreed(run),
  };
}
