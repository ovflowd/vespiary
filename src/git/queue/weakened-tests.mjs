// Work that nobody asked for, such as a CI repair or a clean-up, can turn a
// check green by taking the test away. Its change then needs a person, like one
// of what runs the tests.

import { onOneLine, truncate } from '#core/text.mjs';

/** Folders of tests, and the names runners pick test files by. */
const TEST_PATHS = [
  /(?:^|\/)(?:tests?|__tests__|specs?|e2e|cypress)\//i,
  /[._-](?:test|spec)\.[^./]+$/,
  /(?:^|\/)test_[^/]*\.py$/,
  /(?:Test|Tests|IT)\.(?:java|kt|cs|php|swift)$/,
];

/** Rust keeps tests beside the code they test. */
const INLINE = /\.rs$/;

/** A test that was commented out is gone. A block counts where its mark starts
 * the line, as `/*` also stands in patterns such as `src/*`. */
const BLOCKS = /^[ \t]*\/\*[\s\S]*?\*\//gm;

/** Lines that are only a comment. */
const COMMENTS = /^\s*(?:\/\/|\/\*|\*|#(?!\[)).*$/gm;

/** Where a test starts. */
const DECLARED =
  /(?<![\w.$])(?:it|test)\s*\(|^[ \t]*(?:it|specify|scenario)[ \t]+['"{]|\bfunc\s+(?:Test|Fuzz)\w*|\bfunction\s+test\w*|\bdef\s+test\w*|#\[(?:\w+::)?test\b|@Test\b|\[(?:Fact|Theory|Test|TestMethod)\b/gm;

/** Swift's start in lower case, which in Go is no test. */
const SWIFT = /\bfunc\s+test\w*/g;

/** What keeps a test from running, or the others beside it. */
const SKIPPED =
  /\.(?:skip|only|todo|skipIf|fixme)\b|\b(?:it|test)\.fail\b|(?<![\w.$])(?:xit|xtest|xdescribe)\s*\(|^[ \t]*(?:xit|xspecify|xdescribe|xcontext|skip|pending)(?:[ \t]+['"{]|[ \t]*$)|\bt\.Skip(?:Now|f)?\s*\(|#\[ignore\b|@(?:Disabled|Ignore)\b|\bpytest\.(?:mark\.)?(?:skip|skipif|xfail)\b|\bunittest\.skip|\b(?:skipTest|SkipTest|markTestSkipped|XCTSkip)\b|\b(?:skip|todo)\s*:/gm;

/** A Go file with one is left out of builds that do not ask for it. */
const BUILD_TAG = /^\/\/(?:go:build|[ \t]*\+build)\b/gm;

/** @param {string} path - A changed file
 * @returns {boolean} Whether it is a file of tests by its place or name */
const isTest = path => TEST_PATHS.some(pattern => pattern.test(path));

/** @param {string} path - A changed file
 * @returns {boolean} Whether its content says whether tests were taken away */
export const mayHoldTests = path => isTest(path) || INLINE.test(path);

/** @param {string} path - A file
 * @param {string} text - Its text
 * @returns {{declared:number,skipped:number}} Its tests, and what skips any */
const counted = (path, text) => {
  const code = text.replaceAll(BLOCKS, '').replaceAll(COMMENTS, '');
  const tagged = text.match(BUILD_TAG)?.length ?? 0;
  const swift = path.endsWith('.swift') ? (code.match(SWIFT)?.length ?? 0) : 0;
  return {
    declared: (code.match(DECLARED)?.length ?? 0) + swift,
    skipped: (code.match(SKIPPED)?.length ?? 0) + tagged,
  };
};

/** Counts, not meaning: a weaker assertion is for the review to see.
 * @param {string} path - A file that may hold tests
 * @param {string|undefined} before - Its text, none for a new file
 * @param {string|undefined} after - Its text, none if it went or moved
 * @returns {boolean} Whether tests are gone or skipped */
export function weakensTests(path, before, after) {
  const old = counted(path, before ?? '');
  if (after === undefined) {
    return isTest(path) || old.declared > 0;
  }
  const now = counted(path, after);
  return now.declared < old.declared || now.skipped > old.skipped;
}

/** A retry, a longer limit or a wait can hide a flaky test without taking one
 * away. An `await` is none. */
const EASED =
  /retry|retries|time[-_]?out|sleep|delay|(?<!a)wait|\.(?:skip|only|todo|fixme)\b/i;
const ASSERTED = /(?<![a-z])(?:assert|expect)/gi;

/** @param {string} [text] - Of a file
 * @returns {number} About how many assertions it has */
const assertionsIn = (text = '') => text.match(ASSERTED)?.length ?? 0;

/** A guess that helps the person who approves a repair of tests.
 * @param {string} path - A changed file
 * @param {string|undefined} before - Its text, none for a new file
 * @param {string|undefined} after - Its text, none if it went or moved
 * @returns {{rank:number,how:string}|undefined} How the change may make its
 * tests ask less, the surer the sign the lower the rank */
export function easedBy(path, before, after) {
  if (!mayHoldTests(path)) {
    return;
  }
  if (weakensTests(path, before, after)) {
    return { rank: 0, how: 'removes or skips tests' };
  }
  if (assertionsIn(after) < assertionsIn(before)) {
    return { rank: 1, how: 'has fewer assertions' };
  }
  const old = new Set((before ?? '').split('\n').map(line => line.trim()));
  const added = (after ?? '')
    .split('\n')
    .map(line => line.trim())
    .find(line => !old.has(line) && EASED.test(line));
  if (added) {
    // A request is read as Markdown, where a carriage return ends a line too.
    const line = truncate(onOneLine(added).replaceAll('`', "'"), 120);
    return { rank: 2, how: `adds \`${line}\`` };
  }
}
