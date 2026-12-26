import { conflict } from '#core/errors.mjs';

import { pathForHand } from './git-jail/fixed.mjs';

/** @import {GitOptions, WorkspaceContext} from './types.d.ts' */
/** @typedef {{path:string,before:string,now:string,change:string}} Difference */

/** Names come and go as Git quotes them, since they need not be UTF-8.
 * @param {WorkspaceContext} context - Git runner
 * @param {GitOptions} options - Checkout
 * @param {string[]} args - Command that lists files
 * @returns {Promise<string[]>} Its lines */
const list = async (context, options, args) => {
  const out = await context.run(
    ['-c', 'core.quotePath=true', ...args],
    options
  );
  return out.split('\n').filter(Boolean);
};

/** What Git writes after a backslash for some bytes. */
const ESCAPES = new Map([
  ['a', '\x07'],
  ['b', '\b'],
  ['t', '\t'],
  ['n', '\n'],
  ['v', '\v'],
  ['f', '\f'],
  ['r', '\r'],
]);

/** Take off the quotes, as our own messages and lists have none.
 * @param {string} name - As Git quotes it
 * @returns {string} The name itself */
const readable = name => {
  if (!name.startsWith('"')) {
    return name;
  }
  const bytes = name
    .slice(1, -1)
    .replaceAll(/\\([0-7]{3}|.)/g, (_, code) =>
      code.length === 3
        ? String.fromCharCode(Number.parseInt(code, 8))
        : (ESCAPES.get(code) ?? code)
    );
  return Buffer.from(bytes, 'latin1').toString();
};

/** Take off the slash, as the index has names of repositories without one.
 * @param {string} name - As Git quotes it
 * @returns {string} The same for a folder */
const withoutSlash = name => name.replace(/\/("?)$/, '$1');

/** Unlike `git add`, this does not run `git status` in each repository in the
 * checkout.
 * @param {WorkspaceContext} context - Git runner
 * @param {GitOptions} options - Checkout
 * @param {string[]} change - What to do with the entries
 * @param {string[]} entries - Quoted names, or index records */
const updateIndex = async (context, options, change, entries) => {
  if (entries.length) {
    const input = [...entries, ''].join('\n');
    await context.run(['update-index', ...change], { ...options, input });
  }
};

/** What differs from the index. In a conflict, only that it is one. Nobody reads
 * the ids, and long ones would fill the output a command may have.
 * @param {WorkspaceContext} context - Git runner
 * @param {GitOptions} options - Checkout
 * @returns {Promise<Difference[]>} One for each path */
const differences = async (context, options) => {
  const rows = await list(context, options, [
    'diff-files',
    '-0',
    '--raw',
    '--abbrev=4',
  ]);
  return rows.map(row => {
    const [fields, path] = row.split('\t');
    const [before, now, , , change] = fields.slice(1).split(' ');
    return { path, before, now, change };
  });
};

/** Without core.fileMode, a file in conflict has the mode of our side, or of the
 * first one if we deleted it. Then its text does not count for line ends.
 * @param {WorkspaceContext} context - Git runner
 * @param {GitOptions} options - Checkout
 * @param {Set<string>} files - Files in conflict that are still files
 * @returns {Promise<string[]>} Index records of that side */
const oneSide = async (context, options, files) => {
  if (!files.size) {
    return [];
  }
  const entries = await list(context, options, ['ls-files', '--unmerged']);
  const none = await context.run(['hash-object', '-w', '--stdin'], {
    ...options,
    input: '',
  });
  const records = new Map();
  for (const entry of entries) {
    const [fields, path] = entry.split('\t');
    const [mode, id, side] = fields.split(' ');
    if (files.has(path) && (side === '2' || !records.has(path))) {
      const text = side === '2' ? id : none.trim();
      records.set(path, `${mode} ${text} 0\t${path}`);
    }
  }
  return [...records.values()];
};

/** Put what is on disk into the index.
 * @param {WorkspaceContext} context - Git runner
 * @param {GitOptions} options - Checkout
 * @param {Difference[]} rows - What differs
 * @param {string[]} [added] - New files and repositories */
const stage = async (context, options, rows, added = []) => {
  const kept = rows.filter(row => row.now !== '000000');
  // The index takes no repository in place of a file. Anything else stays until
  // it is replaced: if that fails, the next try must still know the file.
  const gone = rows.filter(
    row => row.now === '000000' || (row.change === 'T' && row.now === '160000')
  );
  const files = kept.filter(
    row => row.change === 'U' && row.now.startsWith('100')
  );
  const records = await oneSide(
    context,
    options,
    new Set(files.map(row => row.path))
  );
  await updateIndex(
    context,
    options,
    ['--force-remove', '--stdin'],
    gone.map(row => row.path)
  );
  await updateIndex(context, options, ['--index-info'], records);
  await updateIndex(
    context,
    options,
    ['--add', '--remove', '--replace', '--stdin'],
    [...kept.map(row => row.path), ...added]
  );
};

/** Stage all conflicts as they are on disk now.
 * @param {WorkspaceContext} context - Git runner
 * @param {GitOptions} options - Checkout */
export async function stageConflicts(context, options) {
  const rows = await differences(context, options);
  await stage(
    context,
    options,
    rows.filter(row => row.change === 'U')
  );
}

/** The submodules the project ignores, wherever they are.
 * @param {WorkspaceContext} context - Git runner
 * @param {GitOptions} options - Checkout
 * @returns {Promise<Set<string|undefined>>} Their paths */
const ignoredSubmodules = async (context, options) => {
  const values = new Map();
  const keys = String.raw`^submodule\..*\.(path|ignore)$`;
  // By its name, the jail reads it as a file of the checkout.
  const args = ['config', '-f', '.gitmodules', '-z', '--get-regexp', keys];
  const out = await context.probe(args, options);
  for (const entry of (out ?? '').split('\0')) {
    const [key, value] = entry.split('\n', 2);
    values.set(key, value);
  }
  const ignored = [...values.keys()].filter(
    key => key.endsWith('.ignore') && values.get(key) === 'all'
  );
  return new Set(
    ignored.map(key => values.get(key.replace(/ignore$/, 'path')))
  );
};

/** What differs only because a submodule the project ignores is elsewhere.
 * @param {WorkspaceContext} context - Git runner
 * @param {GitOptions} options - Checkout
 * @param {Difference[]} rows - What differs
 * @returns {Promise<Set<Difference>>} These of them */
const ignoredMoves = async (context, options, rows) => {
  const moved = rows.filter(
    row => row.change === 'M' && row.before === '160000'
  );
  if (!moved.length) {
    return new Set();
  }
  const submodules = await ignoredSubmodules(context, options);
  return new Set(moved.filter(row => submodules.has(readable(row.path))));
};

/** Whether a checkout has changes nobody saved. Projects ignore a submodule
 * because it is often elsewhere, so that is none.
 * @param {WorkspaceContext} context - Git runner
 * @param {GitOptions} options - Checkout
 * @param {string[]} [untracked] - Which new files count
 * @returns {Promise<boolean>}
 * True for changes outside the allowed submodule exclusions.
 */
export async function hasChanges(context, options, untracked = []) {
  const status = ['status', '--porcelain', ...untracked];
  const changes = await list(context, options, status);
  if (!changes.some(change => change.startsWith(' M '))) {
    return changes.length > 0;
  }
  const rows = await differences(context, options);
  const moves = await ignoredMoves(context, options, rows);
  const paths = new Set(Array.from(moves, row => readable(row.path)));
  return changes.some(
    change => !change.startsWith(' M ') || !paths.has(readable(change.slice(3)))
  );
}

/** Stage what `git add -A` would.
 * @param {WorkspaceContext} context - Git runner
 * @param {GitOptions} options - Checkout
 * @param {Set<string>} ignored - Files that stay out */
export async function stageAll(context, options, ignored) {
  const untracked = ['ls-files', '--others', '--exclude-standard'];
  const others = await list(context, options, untracked);
  const added = others.filter(path => !ignored.has(readable(path)));
  let rows = await differences(context, options);
  const moves = await ignoredMoves(context, options, rows);
  if (moves.size) {
    const version = await context.run(['version'], options);
    const [major, minor] = version.replace(/^\D*/, '').split('.').map(Number);
    // Before, `git add` did save them.
    if (major > 2 || minor >= 54) {
      rows = rows.filter(row => !moves.has(row));
    }
  }
  // A new repository is listed as a folder.
  const files = added.map(withoutSlash);
  await stage(context, options, rows, files);

  // `update-index` only warns about a name Git never saves, and nothing lists a
  // repository without a commit in place of a file until that file is gone.
  const deleted = rows.filter(row => row.now === '000000');
  const wanted = new Set([...files, ...deleted.map(row => row.path)]);
  const left = await list(context, options, untracked);
  const still = await differences(context, options);
  const refused =
    left.map(withoutSlash).find(path => wanted.has(path)) ??
    still.find(row => row.change === 'T')?.path;
  if (refused) {
    throw conflict(
      `Git refuses to save ${pathForHand(readable(refused)).shown}, because of its name, because it is a link, or because it is a repository without a commit. While no job runs, the owner must change or remove it. Then retry the job.`
    );
  }
}
