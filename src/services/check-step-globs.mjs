// The patterns of `when`, `everything` and `tests` in the list of check steps.
// Only `*` and `**`, so that matching never takes more than pattern times path.

export const MAX_PATHS = 4096;

/** More would let one pattern backtrack at length. */
const STARS_PER_PART = 2;

/**
 * Other glob syntax would match nothing, and a step would then not run. `[id]`
 * and `(group)` are real folder names, but next to a `*` they are meant as a set.
 */
const OTHER_SYNTAX = /[{}?|\\\0]|^[!/]|\*[^/]*[[\]]|[[\]][^/]*\*/;

/**
 * @param {string} glob - A pattern from the list
 * @returns {boolean} Whether it uses only what `globMatches` reads
 */
export const validGlob = glob =>
  !OTHER_SYNTAX.test(glob) &&
  glob
    .split('/')
    .every(
      part =>
        part === '**' ||
        (!['', '.', '..'].includes(part) &&
          !part.includes('**') &&
          part.split('*').length <= STARS_PER_PART + 1)
    );

/**
 * @param {string} pattern - One part of a glob
 * @param {string} name - One part of a path
 * @returns {boolean} Whether `*` can stand for what the pattern leaves open
 */
const partMatches = (pattern, name) => {
  const [first = '', ...rest] = pattern.split('*');
  const last = rest.pop();
  if (last === undefined) {
    return name === first;
  }
  if (!name.startsWith(first) || !name.endsWith(last)) {
    return false;
  }
  let at = first.length;
  for (const piece of rest) {
    const found = name.indexOf(piece, at);
    if (found < 0) {
      return false;
    }
    at = found + piece.length;
  }
  return at <= name.length - last.length;
};

/**
 * Matches from the root of the repository; `**` stands for any number of
 * folders, and `*` for part of one name, also of a hidden one.
 *
 * @param {string} glob - A valid pattern
 * @param {string} path - A path in the repository
 * @returns {boolean} Whether it matches
 */
export const globMatches = (glob, path) => {
  const pattern = glob.split('/');
  const names = path.split('/');
  let p = 0;
  let n = 0;
  let stars = -1;
  let resume = 0;
  while (n < names.length) {
    if (pattern[p] === '**') {
      stars = p++;
      resume = n;
    } else if (p < pattern.length && partMatches(pattern[p], names[n])) {
      p++;
      n++;
    } else if (stars >= 0) {
      p = stars + 1;
      n = ++resume;
    } else {
      return false;
    }
  }
  return pattern.slice(p).every(part => part === '**');
};

/**
 * A change also calls for a step below a folder that a pattern names, so that
 * `src` is met by `src/a.js`. Not for `tests`: any file in it would be a test.
 *
 * @param {string[]} globs - Patterns of `when` or `everything`
 * @param {string} path - A changed file
 * @returns {boolean} Whether one of them calls for it
 */
const calls = (globs, path) =>
  globs.some(glob =>
    globMatches(/\*[^/]*$/.test(glob) ? glob : `${glob}/**`, path)
  );

/**
 * @param {{everything: string[], steps: {when: string[], tests: string[]}[]}} list - The steps of a project
 * @param {string[]} paths - Changed files
 * @returns {{all: boolean, steps: {when: boolean, tests: string[]}[]}} Whether
 * a file is one where everything runs, and for each step whether its `when`
 * is met and which of the files are tests of it. With `all`, every step is met
 * and has no tests, so that none is run for some of them only.
 */
export const matchPaths = ({ everything, steps }, paths) => {
  const all = paths.some(path => calls(everything, path));
  return {
    all,
    steps: steps.map(({ when, tests }) => ({
      when: all || paths.some(path => calls(when, path)),
      tests: all
        ? []
        : paths.filter(path => tests.some(glob => globMatches(glob, path))),
    })),
  };
};
