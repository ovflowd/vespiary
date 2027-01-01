/**
 * How a review sees a commit: nothing of what was committed hides a part of it.
 */
import { appendFile, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { writeFileAtomic } from '#core/atomic-write.mjs';

import { chmodNoFollow } from './files.mjs';

/** Every file shows as text in a diff. Info attributes go before those of any
 * commit. What converts files stays, so that the checkout counts as unchanged. */
export const ATTRIBUTES = '* diff\n';

/**
 * Points a checkout at a Git folder.
 *
 * @param {string} root - The checkout
 * @param {string} gitDir - Where its `.git` file leads
 * @returns {Promise<void>}
 */
export const pointCheckout = async (root, gitDir) => {
  const pointer = join(root, '.git');
  await writeFileAtomic(pointer, `gitdir: ${gitDir}\n`, { mode: 0o640 });
  await chmodNoFollow(pointer, 0o640);
};

/** @param {unknown} base - Review comparison base
 * @param {string} head - Verified checkout
 * @param {(args:string[])=>Promise<string>} run - Git in the review workspace
 * @returns {Promise<string[] | undefined>}
 * Undefined when there is no recorded path list.
 */
export async function reviewPaths(base, head, run) {
  if (
    typeof base !== 'string' ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base)
  ) {
    return;
  }
  const paths = await run([
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    // Also a submodule that `.gitmodules` says to ignore.
    '--ignore-submodules=dirty',
    '--name-only',
    '-z',
    base,
    head,
    '--',
  ]).catch(() => '');
  if (paths.endsWith('\0')) {
    return paths.slice(0, -1).split('\0');
  }
}

/**
 * Sets what keeps a `.gitmodules` file from hiding a submodule from diffs. Its
 * `ignore` goes before every general setting, so each name gets one. Written by
 * hand: the Git jail lets no command change a config.
 *
 * @param {(args: string[]) => Promise<string>} run - Git in the repository
 * @param {string} config - The repository's config file
 * @param {string} commit - Whose `.gitmodules` Git reads
 * @returns {Promise<void>}
 */
export const showSubmodules = async (run, config, commit) => {
  const listed = await run(['ls-tree', commit, '--', '.gitmodules']);
  if (!listed) {
    return;
  }
  const names = await run([
    'config',
    '--blob',
    `${commit}:.gitmodules`,
    '--name-only',
    '--null',
    '--list',
  ]);
  const sections = names.split('\0').flatMap(key => {
    const name = /^submodule\.(.*)\.ignore$/.exec(key)?.[1];
    return name === undefined
      ? []
      : [
          `[submodule "${name.replaceAll(/["\\]/g, '\\$&')}"]\n\tignore = none\n`,
        ];
  });
  if (sections.length) {
    await appendFile(config, sections.join(''));
  }
};

/**
 * Git with the checkout as its work tree, whose output has a character for each
 * byte: names need not be UTF-8.
 *
 * @typedef {(args: string[], input?: Buffer) => Promise<string>} ByteRun
 */

/** The user's own excludes are not the commit's, whatever that file is called. */
const RULES = ['-c', 'core.excludesFile=/dev/null'];

/**
 * @param {string} out - Git's `-z` output
 * @returns {string[]} Its entries
 */
const entriesOf = out => out.split('\0').filter(Boolean);

/**
 * @param {Iterable<string>} paths - Paths, a character for each byte
 * @returns {Buffer} The stdin of a `-z --stdin` command
 */
const asInput = paths =>
  Buffer.from([...paths].map(path => `${path}\0`).join(''), 'latin1');

/**
 * @param {ByteRun} run - Git in the checkout
 * @returns {Promise<string[]>} The tracked files that an ignore file hides
 */
const hiddenFiles = async run => {
  const out = await run([
    ...RULES,
    'ls-files',
    '-z',
    '--cached',
    '--ignored',
    '--exclude-standard',
  ]);

  return entriesOf(out);
};

/**
 * @param {ByteRun} run - Git in the checkout
 * @param {string[]} hidden - The tracked files that are hidden
 * @returns {Promise<Map<string, Set<number>>>} The lines of each `.gitignore`
 * that hide one
 */
const hidingLines = async (run, hidden) => {
  /** @type {Map<string, Set<number>>} */
  const lines = new Map();
  const said = await run(
    [...RULES, 'check-ignore', '--no-index', '--verbose', '-z', '--stdin'],
    asInput(hidden)
  );

  // Source, line, pattern and path for each.
  const fields = said.split('\0');
  for (let i = 0; i + 3 < fields.length; i += 4) {
    const source = fields[i] ?? '';
    if (source.endsWith('.gitignore')) {
      lines.set(
        source,
        (lines.get(source) ?? new Set()).add(Number(fields[i + 1]))
      );
    }
  }

  return lines;
};

/**
 * @param {string} root - The checkout
 * @param {string} path - A file in it, a character for each byte
 * @returns {Buffer} What the file system knows it by
 */
const placeOf = (root, path) =>
  Buffer.concat([Buffer.from(`${root}/`), Buffer.from(path, 'latin1')]);

/**
 * @param {string} path - A file
 * @returns {string[]} The folders it is in, each with its slash, and the top
 */
const foldersOf = path => [
  '',
  ...Array.from(path.matchAll(/\//g), ({ index }) => path.slice(0, index + 1)),
];

/**
 * @param {ByteRun} run - Git in the checkout
 * @returns {Promise<{ rules: Set<string>, others: string[] }>} The tracked
 * `.gitignore` files, and the ignore files that go: those for search tools
 * alone, and each link, which they follow and Git does not read
 */
const ignoreFiles = async run => {
  const listed = await run([
    'ls-files',
    '-s',
    '-z',
    '--',
    ':(glob)**/.ignore',
    ':(glob)**/.rgignore',
    ':(glob)**/.gitignore',
  ]);
  /** @type {Set<string>} */
  const rules = new Set();
  const others = [];
  for (const entry of entriesOf(listed)) {
    const path = entry.slice(entry.indexOf('\t') + 1);
    const own = path === '.gitignore' || path.endsWith('/.gitignore');
    if (own && !entry.startsWith('120000 ')) {
      rules.add(path);
    } else {
      others.push(path);
    }
  }

  return { rules, others };
};

/**
 * Takes out of a checkout what its commit hides others of it from search tools
 * with: its ignore files, and each `.gitignore` line that names a tracked file.
 * The other lines stay, so what setup installs stays out of searches. Where a
 * file is still hidden then, the `.gitignore` files above it go. Git is told to
 * leave what changed alone, so that none of it counts as a change.
 *
 * @param {ByteRun} run - Git in the checkout
 * @param {string} root - The checkout
 * @returns {Promise<Buffer | null>} The tracked files it removed or changed, as
 * the stdin of `update-index -z --stdin`
 */
export const unhide = async (run, root) => {
  const { rules, others } = await ignoreFiles(run);
  /** @type {Set<string>} */
  const changed = new Set();
  /**
   * @param {Iterable<string>} paths - Tracked files
   * @returns {Promise<void>}
   */
  const remove = async paths => {
    for (const path of paths) {
      await rm(placeOf(root, path), { force: true });
      changed.add(path);
    }
  };
  await remove(others);

  let hidden = await hiddenFiles(run);
  /** @type {string[]} */
  let written = [];
  if (hidden.length) {
    // One round: Git names the last line that matches alone, and a file can
    // have any number of them. `check-ignore` also crashes for a file far
    // below the `.gitignore` that names it.
    const lines = await hidingLines(run, hidden).catch(() => new Map());
    for (const [path, numbers] of lines) {
      await blankLines(placeOf(root, path), numbers);
      // Not one that setup wrote: Git cannot be told to leave that alone.
      if (rules.has(path)) {
        changed.add(path);
      }
    }
    written = [...lines.keys()].filter(path => !rules.has(path));
    hidden = await hiddenFiles(run);
  }
  // A rule counts below its own file alone, so none is left that the removal
  // of all above a file lets through.
  if (hidden.length) {
    const above = new Set(hidden.flatMap(foldersOf));
    /**
     * @param {string} path - A `.gitignore`
     * @returns {boolean} Whether a file that is still hidden is below it
     */
    const isAbove = path => above.has(path.slice(0, -'.gitignore'.length));
    await remove([...rules].filter(isAbove));
    // Setup's own, which Git does not track, so none of it is marked.
    for (const path of written.filter(isAbove)) {
      await rm(placeOf(root, path), { force: true });
    }
  }
  if (!changed.size) {
    return null;
  }
  const input = asInput(changed);
  await run(['update-index', '--skip-worktree', '-z', '--stdin'], input);

  return input;
};

/**
 * @param {Buffer} file - A text file
 * @param {Set<number>} numbers - Lines of it, counted from 1
 * @returns {Promise<void>}
 */
const blankLines = async (file, numbers) => {
  // Byte by byte: names need not be UTF-8.
  const text = await readFile(file, 'latin1');
  const lines = text
    .split('\n')
    .map((line, i) => (numbers.has(i + 1) ? '' : line));
  await writeFile(file, lines.join('\n'), 'latin1');
};
