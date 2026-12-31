import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { REFUSED } from '../workspace-context.mjs';

/** Git commands the executor may run, and why none starts a git that looks at a
 * checkout. The options of our own git do not reach one of those. */
const ALLOWED = {
  'index-pack': 'checks a pack in a repository of our own',
  add: 'only without an agent user, as the runners refuse it',
  'cat-file': 'reads objects',
  'check-ignore': 'reads ignore rules and names',
  'check-ref-format': 'reads its argument',
  'checkout-index': 'writes files of a review export, in a sandbox',
  'cherry-pick': 'only --no-commit, and without fetches in submodules',
  clone: 'has --no-checkout',
  commit: 'finds no autostash and starts no maintenance',
  'commit-tree': 'writes an object',
  config: 'reads settings',
  diff: 'has the option of the runners',
  'diff-files': 'has the option of the runners',
  'diff-tree': 'compares two commits',
  fetch: 'runs elsewhere, or in a project folder of the owner',
  'for-each-ref': 'reads refs',
  grep: 'reads the index or a commit',
  'hash-object': 'writes an object',
  init: 'makes a repository of our own',
  lfs: 'loads files into a repository of our own',
  log: 'compares commits',
  'ls-files': 'reads names',
  'ls-remote': 'needs no checkout',
  'ls-tree': 'reads a commit',
  'merge-base': 'reads commits',
  'merge-tree': 'reads commits, without fetches in submodules',
  mktree: 'writes an object',
  mv: 'moves files only, see renumber',
  'pack-objects': 'reads commits',
  push: 'runs in a repository of our own',
  'read-tree': 'never updates submodules',
  remote: 'reads and sets the address of the shared clone',
  reset: 'at most stores an autostash, which reads no files',
  restore: 'never updates submodules',
  'rev-list': 'reads commits',
  'rev-parse': 'reads refs',
  status: 'has the option of the runners',
  'symbolic-ref': 'reads a ref',
  'update-index': 'takes the commit of a submodule from its refs',
  'update-ref': 'writes refs',
  version: 'reads nothing',
  worktree: 'only add, which resets the new checkout, and prune',
  'write-tree': 'writes an object',
  // No commands, but a kind of request and a remote.
  login: '',
  origin: '',
};
/** These start git in a submodule, or change its config, at least in some form. */
const RISKY = [
  ...REFUSED,
  'clean',
  'commit',
  'diff',
  'diff-files',
  'diff-index',
  'mv',
  'status',
];
/** For these the runners add an option. */
const SAFE = new Set(['commit', 'diff', 'diff-files', 'diff-index', 'status']);
/** Forms that finish work a job left, or look at a checkout. */
const BAD_FORMS =
  /'--(?:continue|skip|abort|quit|autostash)'|'commit',[^\]]*'(?:-a|--all)'|'worktree',\s*'(?:remove',(?!\s*'--force')|move|repair)/;

/** Places of the risky commands outside the runners of `createWorkspaceContext`,
 * which keep git out of repositories in a checkout. Say here why each cannot
 * start git in one. */
const ELSEWHERE = {
  // Own fetch and diff repositories without a checkout, and two commits.
  'src/git/queue/candidate-history.mjs': ['diff', 'diff'],
  'src/git/queue/containment.mjs': ['diff'],
  'src/git/queue/equivalence.mjs': ['diff'],
  'src/git/range-diff.mjs': ['diff'],
  'src/sources/writes.mjs': ['diff'],
  // The files it pulls never have a `.git`, and agents cannot write there.
  'src/sources/snapshot.mjs': ['add', 'commit', 'status'],
  // Has the option itself.
  'src/janitor/worktrees.mjs': ['status'],
  // Only without an agent user.
  'src/executor/merge-work.mjs': ['add', 'add', 'add', 'add'],
  // A way to merge, and the commands its runners refuse.
  'src/executor/finalize.mjs': ['rebase'],
  'src/executor/workspace-context.mjs': ['add'],
  // Only of files.
  'src/executor/conflict-hunks.mjs': ['mv'],
};

/** What can stand before a command: spread lists, `-c`, `-C` and long options,
 * each with a literal, a template or a variable as its value. */
const GLOBAL = String.raw`(?:\s*(?:\.\.\.\w[\w.]*(?:\([^)]*\))?|'-[cC]',\s*(?:'[^']*'|[\w.]+|${'`[^`]*`'})|'--[^']*'|${'`--[^`]*`'}),)*\s*`;

/** The scan knows a command as the first plain string of an array, or of the
 * arguments of `run`, `probe`, `list`, `git` or `gitTry`. It does not see one
 * that a variable names. */
it('has no other git command that could start git in a repository in a checkout', async () => {
  const root = fileURLToPath(new URL('../../..', import.meta.url));
  const files = await readdir(join(root, 'src'), { recursive: true });
  const calls = new RegExp(
    String.raw`\b(?:run|probe|list|git|gitTry|runGit|readGit)\(\s*(?:context,\s*options,\s*)?\[?${GLOBAL}'([a-z][a-z-]*)'\s*[,\])]`,
    'g'
  );
  const risky = new RegExp(
    String.raw`(?:(?<!\w)\[|\b(?:run|probe|git|gitTry|runGit|readGit)\()${GLOBAL}'(${RISKY.join('|')})'\s*[,\])]`,
    'g'
  );
  /** @type {Record<string, string[]>} */
  const found = {};
  const unknown = [];
  for (const name of files) {
    const path = `src/${name.replaceAll('\\', '/')}`;
    if (!path.endsWith('.mjs') || path.includes('__tests__')) {
      continue;
    }
    const text = await readFile(join(root, path), 'utf8');
    // The other files of the executor use its runners.
    const direct =
      /\b(?:git|gitTry|runGit|readGit)\b[^}]*\} from '(?:\.|#executor)\/git\.mjs'|['"]git'[,)]|\bgit\.(?:run|probe)\(|\bHARDENED_GIT\b/;
    const executor = path.startsWith('src/executor/');
    if (!executor && !direct.test(text)) {
      continue;
    }
    if (executor) {
      const names = Array.from(text.matchAll(calls), m => m[1]);
      unknown.push(
        ...names.filter(command => !Object.hasOwn(ALLOWED, command))
      );
      assert.doesNotMatch(text, BAD_FORMS, path);
    }
    const commands = Array.from(text.matchAll(risky), m => m[1]);
    const guarded =
      executor && !direct.test(text)
        ? commands.filter(command => !SAFE.has(command))
        : commands;
    if (guarded.length) {
      found[path] = guarded.toSorted();
    }
  }
  assert.deepEqual(unknown, []);
  assert.deepEqual(found, ELSEWHERE);
  for (const [text, command] of [
    ["run(['-C', dir, 'status'])", 'status'],
    ["git('--no-pager', `--git-dir=${dir}`, 'stash', 'list')", 'stash'],
    ["x = ['-c', `a=${b}`, ...flags(c), 'rebase', 'x']", 'rebase'],
  ]) {
    const seen = Array.from(text.matchAll(risky), m => m[1]);
    assert.deepEqual(seen, [command]);
  }
});
