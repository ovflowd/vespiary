// Work that nobody asked for, such as a CI repair or a clean-up, can turn a
// check green by taking the test away. Its change then needs a person, like one
// of what runs the tests.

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
