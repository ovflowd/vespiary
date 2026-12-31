import { posix } from 'node:path';

/**
 * Which files of a repository the words of commands, pipelines and settings
 * name.
 *
 * @typedef {object} Named
 * @property {Set<string>} exact - Words as written
 * @property {Set<string>} further - Those that also name a file further down
 * @property {Set<string>} stems - Paths that may leave out an extension
 * @property {Set<string>} folders - Folders that may be run as a whole
 * @property {string[]} wild - Patterns that pick shell scripts
 */

/** Where one word of a command ends. */
const BETWEEN = /[\s;&|()<>=,"'`]+/;

/** A pattern that picks shell scripts, as in `for f in ci/*.sh`. Other
 * patterns select what to check, and most work matches one. */
const WILD_SCRIPT = /[*?].*\.(?:sh|bash|zsh|ps1)$/i;

/** Shells, whose next word is the file they run. Other programs are also
 * words of prose, as in "node files". */
const SHELLS = new Set(['bash', 'sh', 'zsh', 'pwsh']);

/** @param {string[]} words - The words of a command, in order
 * @returns {string[]} Also the files it runs by a name that does not look like
 * one, as in `bash gate` and `python -m tools.check` */
const withFiles = words =>
  words.flatMap((word, i) => {
    const [first, second] = [words[i - 2] ?? '', words[i - 1] ?? ''];
    if (second === '-m' && /^python3?$/.test(first)) {
      return [word, `./${word.replaceAll('.', '/')}`];
    }
    const runs =
      SHELLS.has(second) || (second.startsWith('-') && SHELLS.has(first));
    return runs && !word.startsWith('-') ? [word, `./${word}`] : [word];
  });

/** Words of folders that hold tests: almost all work changes a file in one. */
const TEST_FOLDER = /(?:^|\/)(?:tests?|__tests__|specs?|e2e)(?:\/|$)/;

/** @param {string} path - Path or word
 * @returns {string} It without the extension of its last part */
const stemOf = path => path.replace(/(?<=[^./])\.[^./]+$/, '');

/** A word that reads as a path also names what it leads to without saying so,
 * as `node scripts/check` runs `check.js` or `check/index.js`.
 * @param {Named} named - The words to compare paths with
 * @param {string} word - One that has `/` or starts with `./`
 * @param {string} name - It from the folder it starts in */
const addRun = (named, word, name) => {
  if (!/^\.\/|\//.test(word)) {
    return;
  }
  const bare = name.replace(/\/+$/, '');
  named.stems.add(bare);
  if (bare.includes('/') && !TEST_FOLDER.test(bare)) {
    named.folders.add(bare);
  }
};

/** A word that looks like a file also names one further down, as after `cd`.
 * @param {string[]} commands - Commands, or their words
 * @returns {Named} The words to compare paths with */
const sortWords = commands => {
  /** @type {Named} */
  const named = {
    exact: new Set(),
    further: new Set(),
    stems: new Set(),
    folders: new Set(),
    wild: [],
  };
  const words = commands.flatMap(command =>
    withFiles(command.split(BETWEEN).filter(Boolean))
  );
  for (const word of words) {
    const name = word.replace(/^(?:\.{1,2}\/)+/, '');
    named.exact.add(name);
    // `./run` says it is a file, also once that is taken off.
    if (/[./]/.test(word)) {
      named.further.add(name);
    }
    addRun(named, word, name);
    if (WILD_SCRIPT.test(name)) {
      named.wild.push(name);
    }
  }
  return named;
};

/** One change asks about each of its paths with the same commands.
 * @type {WeakMap<string[],Named>} */
const sorted = new WeakMap();

/** @param {string[]} tails - A path, and what is left of it after each folder
 * @param {Named} named - The words to compare them with
 * @returns {boolean} Whether a word leads to it */
const isRun = (tails, { stems, folders }) =>
  tails.some(tail => {
    const parts = tail.split('/');
    return (
      stems.has(stemOf(tail)) ||
      parts.some((_, i) => i > 0 && folders.has(parts.slice(0, i).join('/')))
    );
  });

/** @param {string} path - Repository path
 * @param {string[]} commands - Check and setup commands, or their words
 * @returns {boolean} Whether one of them names the file */
export const isNamed = (path, commands) => {
  let named = sorted.get(commands);
  if (!named) {
    named = sortWords(commands);
    sorted.set(commands, named);
  }
  const { exact, further, wild } = named;
  const parts = path.split('/');
  const tails = parts.map((_, i) => parts.slice(i).join('/'));
  return (
    exact.has(path) ||
    tails.slice(1).some(tail => further.has(tail)) ||
    isRun(tails, named) ||
    wild.some(
      pattern =>
        posix.matchesGlob(path, pattern) ||
        posix.matchesGlob(path, `**/${pattern}`)
    )
  );
};

/** What a workflow or action puts around a path: expressions, variables and
 * the marks of YAML. */
const AROUND = /\$\{\{.*?\}\}|\$\{?\w+\}?/g;
const PIPED = /[\s;&|()<>=,"'`:{}[\]]+/;

/** A pipeline reads prose such as a changelog and does not run it. Counting it
 * would hold back most ordinary work. */
const PROSE = /\.(?:md|mdx|markdown)$/i;

/** A pipeline says nothing about where it starts, so a path from the root of
 * the checkout counts too.
 * @param {string} text - A workflow or action file
 * @returns {string[]} The words of it that could name a file */
export const wordsOf = text =>
  withFiles(
    text
      .replaceAll(AROUND, ' ')
      .split(PIPED)
      .map(word => word.replace(/^\/+/, ''))
      .filter(Boolean)
  ).filter(word => !PROSE.test(word));
