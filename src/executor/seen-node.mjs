/** Reads what the `spec` reporter of Node prints: a tree with times, the totals,
 * and then the failed tests again, with their files. */

import { DAY_MS } from '#core/constants.mjs';

import { SLOW_MS } from './check-evidence.mjs';

/** `odd` says that nobody knows the name: it has several lines, of which this is
 * only the first, or a test printed a part of it.
 * @typedef {{name:string,odd:boolean}} Titled */
/** `remarked` says that the line of a failure has a remark.
 * @typedef {Titled & {ms:number,suites:Titled[],remarked?:boolean}} Result */
/** `names` has a number for each name, `failed` nothing for two equal lines, and
 * `last` is what an unmarked line can still belong to.
 * @typedef {{open:Titled[],results:number,names:number[],failed:Map<string,Result|null>,slow:Result[],last?:Titled,ran:Ran,closed:number[],skipped:Set<number>}} Tree */
/** `folders` are those that its error names the file in.
 * @typedef {{line:string,file:string,folders:Set<string>}} Failure */
/** @typedef {{file:string,naming:boolean,failures:Failure[]}} Listing The list at the end */
/** `file` is as the runner sees it from its own folder.
 * `shared` says that another run with the same names need not have run this test.
 * @typedef {{path?:string,ms:number,file:string,folders:string[],shared?:boolean}} Failed Without a path if nobody can tell its name */
/** Not every runner prints the file of a test that passed.
 * @typedef {Pick<Failed,'path'|'ms'> & Partial<Failed>} Slow */
/** What a run says, if all of it agrees. `flaky` counts what the runner itself repeated,
 * `mended` has those of them that are printed to have passed and failed,
 * `untimed` says that it prints no times, `names` has what passed or failed, if
 * all of it is known.
 * @typedef {{ran:number,failed:Failed[],flaky?:number,mended?:Failed[],slow:Slow[],untimed?:boolean,names?:string[]}} Read */

/** Characters of a line, and of a name with those of the suites around it. */
export const LINE_MAX = 4096;
/** Characters of a whole name. A longer one is left out: a page shows 300, and
 * looking for secrets in all of it takes long. */
export const PATH_MAX = 600;
/** Lines kept of each kind. */
export const LINES_MAX = 200;
export const DEPTH_MAX = 32;
/** Names of one run that are sorted for their digest, and their characters. */
const NAMES_MAX = 50_000;
const NAMES_CHARS = 4 * 1024 * 1024;

/** What Node prints after the tree, in this order. */
const TOTALS = [
  'tests',
  'suites',
  'pass',
  'fail',
  'cancelled',
  'skipped',
  'todo',
  'duration_ms',
];
const TOTAL = new RegExp(`^ℹ (${TOTALS.join('|')}) (\\d+(?:\\.\\d+)?)$`);
const FAILING = '✖ failing tests:';
const MARK = /^( *)([✔✖﹣⚠▶]) (.*)$/;
/** Inside of a name it can be the real start of the line: a test printed what stands
 * before it, without a line end. */
const SIGN = /[✔✖﹣⚠▶] /;
const LOCATION = /^test at (.+):\d+:\d+$/;
/** Behind the time of a result: a todo, an expected failure or the reason that
 * the project gave. */
const REMARK = /ms\) # /;
/** A line of the reporter, also if only its start is known. */
const REPORTED = /^(?: *[✔✖﹣⚠▶]|ℹ|test at) /;

/** @param {unknown} condition - What has to be true to say anything */
export function requireProof(condition) {
  if (!condition) {
    throw new Error('Nothing to say about these tests');
  }
}

/** Finds ` (12.5ms)` at the end, or before a remark. Every character is looked
 * at once, whatever the project prints.
 * @param {string} title - End of a result
 * @returns {{name:string,ms:number}|undefined} What stands before the last time, and it */
function timed(title) {
  let end = title.lastIndexOf('ms)');
  while (
    end > 0 &&
    end + 3 < title.length &&
    !title.startsWith(' # ', end + 3)
  ) {
    end = title.lastIndexOf('ms)', end - 1);
  }
  let start = end;
  while (start > 0 && /[\d.]/.test(title[start - 1])) {
    start--;
  }
  const time = title.slice(start, Math.max(start, end));
  return title.startsWith(' (', start - 2) && /^\d+(?:\.\d+)?$/.test(time)
    ? { name: title.slice(0, start - 2), ms: Number(time) }
    : undefined;
}

/** @param {Titled[]} titles - Suites and maybe a test
 * @returns {string|undefined} The whole name, unless it is too long */
function pathOf(titles) {
  const length = titles.reduce((sum, { name }) => sum + name.length + 3, -3);
  return length <= PATH_MAX
    ? titles.map(({ name }) => name).join(' / ')
    : undefined;
}

/** A part of a string can keep all of it, here a whole chunk of the output.
 * @param {string} text - To remember
 * @returns {string} It, on its own */
export const alone = text => Buffer.from(text).toString();

/** @param {string} text - Name
 * @returns {number} A small number that equal names share */
export function numberOf(text) {
  let sum = 0;
  for (let i = 0; i < text.length; i++) {
    sum = Math.imul(sum + text.charCodeAt(i) + 1, 16_777_619);
  }
  return sum;
}

/** What tells which tests a run ran. It is of no use as soon as one name is not
 * certain.
 * @typedef {{add:(name:string|undefined)=>void,doubt:()=>void,names:()=>string[]|undefined}} Ran */

/** @returns {Ran} The names of one run */
export function ranNames() {
  /** @type {string[]|undefined} */
  let names = [];
  let chars = 0;
  /** No digest comes of this run. */
  const doubt = () => {
    names = undefined;
  };
  return {
    doubt,
    /** @param {string|undefined} name - Whole one, or nothing if it is too long */
    add: name => {
      chars += name?.length ?? 0;
      // Sorting more would take too long.
      if (
        name === undefined ||
        SIGN.test(name) ||
        chars > NAMES_CHARS ||
        Number(names?.length) >= NAMES_MAX
      ) {
        doubt();
      }
      names?.push(alone(name ?? ''));
    },
    /** @returns {string[]|undefined} All of them, if each is certain */
    names: () => names,
  };
}

/** Keep what passed or failed, and what else a name can stand for.
 * @param {Tree} tree - With the suites around it
 * @param {{mark:string,title:string,closing:boolean}} line - How it went, its name and time, and whether it is a suite
 * @param {Result} result - Test, or a suite that ends */
function note(tree, { mark, title, closing }, result) {
  // Also in a line that is left out below, so that no name there is odd either.
  if (result.odd || SIGN.test(title)) {
    tree.ran.doubt();
  }
  const path = pathOf([...tree.open, { name: result.name, odd: false }]);
  if (closing && path !== undefined) {
    tree.closed.push(numberOf(path));
  }
  if (mark === '﹣' && path !== undefined) {
    tree.skipped.add(numberOf(path));
  }
  // A skipped test did not pass, nor did a todo or an expected failure, which
  // carry a remark. A failure with one failed, but as no other run can tell.
  const remarked = REMARK.test(title);
  result.remarked = mark === '✖' && remarked;
  if (mark === '✖' || (mark === '✔' && !remarked)) {
    tree.ran.add(path);
  }
}

/** @param {string} title - Name and time
 * @param {Titled[]} suites - Around it
 * @returns {Result} It. Without a time, the name goes on in the next line */
function resultOf(title, suites) {
  const known = timed(title);
  requireProof(!known || known.ms <= DAY_MS);
  return {
    name: known?.name ?? title,
    ms: known?.ms ?? 0,
    odd: !known,
    suites,
  };
}

/** @param {Tree} tree - What came before
 * @param {Titled} suite - Suite that this line closes
 * @param {string} title - Its name and time */
function close(tree, suite, title) {
  // Without a time, more lines of its name follow.
  requireProof(title === suite.name || timed(title)?.name === suite.name);
  tree.last = suite;
}

/** @param {Tree} tree - What came before, with the suites around the test
 * @param {string} name - Of the test, or with something printed before it */
function addName({ open, names }, name) {
  /** @param {string} text - The name, as far as it is known */
  const add = text => {
    const path = pathOf([...open, { name: text, odd: false }]);
    if (path !== undefined) {
      names.push(numberOf(path));
    }
  };
  add(name);
  if (SIGN.test(name)) {
    add(name.split(SIGN).at(-1) ?? '');
  }
}

/** The list at the end proves the names of failed tests, but nothing proves this
 * one.
 * @param {Tree} tree - What came before
 * @param {Result} result - Test that passed
 * @param {string} title - Its name and time */
function addSlow(tree, result, title) {
  if (result.ms > SLOW_MS) {
    result.odd ||= SIGN.test(title);
    result.name = alone(result.name);
    tree.slow.push(result);
  }
}

/** @param {Tree} tree - What came before
 * @param {string} line - Next line of the output */
function readTree(tree, line) {
  const [, indent, mark, title] = MARK.exec(line) ?? [];
  if (!mark) {
    // The time of a name with several lines comes after the last one.
    if (tree.last && timed(line)) {
      tree.last.odd = true;
      tree.ran.doubt();
    }
    return;
  }
  const depth = indent.length / 2;
  const suite = tree.open[depth];
  requireProof(Number.isInteger(depth) && depth <= DEPTH_MAX);
  // A result closes the last open suite. All else is right below it, unless a
  // test printed spaces in front of the line.
  const closes = suite !== undefined && mark !== '▶';
  requireProof(tree.open.length === depth + Number(closes));
  tree.open = tree.open.slice(0, depth);
  if (mark === '▶') {
    tree.last = { name: alone(title), odd: false };
    tree.open.push(tree.last);
    return;
  }
  tree.results++;
  const result = resultOf(title, tree.open);
  tree.last = result;
  if (suite) {
    close(tree, suite, title);
  } else {
    addName(tree, result.name);
  }
  note(tree, { mark, title, closing: Boolean(suite) }, result);
  if (mark === '✖') {
    const key = `✖ ${title}`;
    result.name = alone(result.name);
    tree.failed.set(key, tree.failed.has(key) ? null : result);
  } else if (mark === '✔' && !suite) {
    addSlow(tree, result, title);
  }
  requireProof(tree.failed.size <= LINES_MAX && tree.slow.length <= LINES_MAX);
}

/** @param {Failure|undefined} failure - Whose error this is
 * @param {string} line - Of the error, which names files with their whole path */
export function readError(failure, line) {
  const at = failure ? line.indexOf(`/${failure.file}:`) : -1;
  if (failure && at !== -1 && failure.folders.size < 2) {
    const before = line.slice(0, at);
    const start = Math.max(before.lastIndexOf(' '), before.lastIndexOf('('));
    const folder = before.slice(start + 1).replace(/^file:\/\//, '');
    failure.folders.add(alone(folder));
  }
}

/** @param {Listing} listing - What came before
 * @param {string} line - Next line of the output. Whoever only quotes Node goes on to say something else */
function readListing(listing, line) {
  const { file, naming, failures } = listing;
  if (!line || /^\s/.test(line)) {
    listing.naming &&= !line.startsWith('  ');
    readError(failures.at(-1), line);
    return;
  }
  const at = LOCATION.exec(line);
  listing.file = alone(at?.[1] ?? '');
  if (at) {
    listing.naming = false;
    return;
  }
  // More lines of the name.
  if (naming && !REPORTED.test(line)) {
    return;
  }
  requireProof(/^[✖⚠] /.test(line));
  listing.naming = true;
  if (line.startsWith('✖')) {
    failures.push({ line: alone(line), file, folders: new Set() });
    requireProof(failures.length <= LINES_MAX);
  }
}

/** Node reports a file without tests as if it was one. */
const FILE = /\.[cm]?[jt]sx?$/;

/** @param {Result} result - Of the tree
 * @returns {string|undefined} Its whole name, if all of it is known */
const known = result =>
  [...result.suites, result].some(({ odd }) => odd)
    ? undefined
    : pathOf([...result.suites, result]);

/** @param {number[]} numbers - One for each name
 * @param {(string|undefined)[]} paths - Some names
 * @returns {Map<number,number>} How often each of those is there, by its number */
function countOf(numbers, paths) {
  const counts = new Map(paths.map(path => [numberOf(path ?? ''), 0]));
  for (const number of numbers) {
    const count = counts.get(number);
    if (count !== undefined) {
      counts.set(number, count + 1);
    }
  }
  return counts;
}

/** The names alone tell two runs apart. So a failed test can only be known to
 * have run in another if nothing else has its name, and no suite around it can
 * have been left out as a whole.
 * @param {Tree} tree - All of it
 * @param {(Result|null)[]} results - Failed ones
 * @returns {(result:Result)=>boolean} Whether one of them cannot be told apart */
function sharedIn({ names, closed, skipped }, results) {
  const paths = results.map(result => (result ? known(result) : undefined));
  const counts = countOf([...names, ...closed], paths);
  return result => {
    const around = result.suites.map((_, i) =>
      pathOf(result.suites.slice(0, i + 1))
    );
    return (
      Boolean(result.remarked) ||
      Number(counts.get(numberOf(known(result) ?? ''))) > 1 ||
      around.some(path => skipped.has(numberOf(path ?? '')))
    );
  };
}

/** Whatever does not add up is no result.
 * @param {Record<string,number>} totals - What Node counted
 * @param {Tree} tree - Lines before that
 * @param {Listing} listing - Lines after it
 * @returns {Read} The tests to tell about */
function agreed(totals, tree, { failures }) {
  const { open, results, names, failed, slow } = tree;
  const { tests, suites, pass, fail, cancelled, skipped, todo } = totals;
  requireProof(cancelled === 0 && tests === pass + fail + skipped + todo);
  // Else a line is missing or invented, maybe that of a slow test.
  requireProof(results === tests + suites && !open.length);
  requireProof(failures.length === fail);
  // The tree names no file, so nobody can tell two of one name apart.
  const paths = slow.map(known);
  const times = countOf(names, paths);
  const shared = sharedIn(
    tree,
    failures.map(({ line }) => failed.get(line) ?? null)
  );
  return {
    ran: tests - skipped,
    names: tree.ran.names(),
    slow: slow.flatMap(({ ms }, i) => {
      const path = paths[i];
      const only = path !== undefined && times.get(numberOf(path)) === 1;
      return only && !FILE.test(path) ? [{ path, ms }] : [];
    }),
    failed: failures.map(({ line, file, folders }) => {
      const result = failed.get(line);
      requireProof(result !== undefined);
      return {
        path: result ? known(result) : undefined,
        ms: result?.ms ?? 0,
        file,
        folders: [...folders],
        ...(result && shared(result) && { shared: true }),
      };
    }),
  };
}

/** @returns {{line:(line:string,whole:boolean)=>void,result:()=>Read}}
 * Takes each line, or its start if it is too long. Both throw if there is nothing to say */
export function nodeReader() {
  /** @type {Tree} */
  const tree = {
    open: [],
    results: 0,
    names: [],
    failed: new Map(),
    slow: [],
    ran: ranNames(),
    closed: [],
    skipped: new Set(),
  };
  /** @type {Listing} */
  const listing = { file: '', naming: false, failures: [] };
  /** @type {Record<string,number>} */
  const totals = {};
  let counted = 0;
  let listed = false;
  return {
    /** @param {string} line - A line, or its start
     * @param {boolean} whole - Whether it is all of it */
    line: (line, whole) => {
      // The error of a failed test can say anything, but it is indented.
      if (listed && /^\s/.test(line)) {
        readListing(listing, line);
        return;
      }
      requireProof(!REPORTED.test(line) || (whole && !line.includes('\uFFFD')));
      const [, name, count] = TOTAL.exec(line) ?? [];
      if (name) {
        requireProof(name === TOTALS[counted]);
        counted++;
        totals[name] = Number(count);
      } else if (listed) {
        readListing(listing, line);
      } else if (counted === TOTALS.length) {
        listed = line === FAILING;
        requireProof(listed || !line.trim() || line.startsWith('ℹ '));
        // A missed limit of the coverage, or a test that failed after its end.
        requireProof(!line.startsWith('ℹ Error:'));
      } else {
        readTree(tree, line);
      }
    },
    /** @returns {Read} The tests to tell about */
    result: () => {
      requireProof(counted === TOTALS.length);
      return agreed(totals, tree, listing);
    },
  };
}
