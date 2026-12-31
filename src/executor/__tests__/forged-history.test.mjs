import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { it } from 'node:test';

import { assertNames } from '#git/commit-names.mjs';
import { plainGitDir, runPlain } from '#git/range-diff.mjs';
import { createSourceGit } from '#sources/git.mjs';
import { reviewSandbox } from '#test/bubblewrap.mjs';
import { createSourceRepo, git } from '#test/executor.mjs';
import {
  shortCommitGraph,
  staleCommitGraph,
  staleMultiPackIndex,
} from '#test/forged-history.mjs';
import { createTestServices } from '#test/services.mjs';

import { runGitHooks } from '../git-hooks.mjs';
import {
  git as run,
  gitConfigEnv,
  gitEnvironmentFrom,
  readGit,
  workspaceConfig,
} from '../git.mjs';
import { materialize, settleExport } from '../review-export.mjs';
import { pinnedEnv } from '../workspace-context.mjs';
import { jailHome } from './fixtures/jail-home.mjs';

/** @import { TestContext } from 'node:test' */
/** @import { LaunchSpec, Supervisor, WrapperRun } from '../types.d.ts' */

/**
 * A repository whose two commits each add a file, and whose indexes say that the
 * last one has the tree of the first, and the last file the content of another.
 *
 * @param {TestContext} t - The test
 * @returns {Promise<{repo: string, head: string, tree: string, blob: string}>}
 * The repository, its newest commit, and the real tree and file of it
 */
const fixture = async t => {
  const repo = await createSourceRepo();
  t.after(() => rm(repo, { recursive: true, force: true }));
  const older = git(repo, ['rev-parse', 'HEAD^{tree}']);
  await writeFile(join(repo, 'app.js'), 'real();\n');
  git(repo, ['add', 'app.js']);
  git(repo, ['commit', '-qm', 'Add the app']);
  const head = git(repo, ['rev-parse', 'HEAD']);
  const tree = git(repo, ['rev-parse', 'HEAD^{tree}']);
  const blob = git(repo, ['rev-parse', 'HEAD:app.js']);
  const readme = git(repo, ['rev-parse', 'HEAD:README.md']);
  await staleMultiPackIndex(repo, blob, readme);
  await staleCommitGraph(repo, head, older);
  return { repo, head, tree, blob };
};

it('reads the objects in every Git of the daemon', async t => {
  const { repo, head, tree, blob } = await fixture(t);
  const options = { cwd: repo, env: gitEnvironmentFrom(process.env) };

  const parsed = await run(['log', '-1', '--format=%T', head], options);
  assert.equal(parsed.trim(), tree);
  const content = await readGit(['cat-file', 'blob', blob], {
    ...options,
    maxBytes: 1000,
  });
  assert.equal(String(content), 'real();\n');
});

it('reads the objects in the sandbox of Git', async t => {
  const h = await jailHome(t);
  if (!h) {
    return;
  }
  const mine = await h.prepare('j_mine');
  const older = git(mine.root, ['rev-parse', 'HEAD^{tree}']);
  await writeFile(join(mine.root, 'app.js'), 'real();\n');
  git(mine.root, ['add', 'app.js']);
  git(mine.root, ['commit', '-qm', 'Add the app']);
  const head = git(mine.root, ['rev-parse', 'HEAD']);
  const tree = git(mine.root, ['rev-parse', 'HEAD^{tree}']);
  await staleCommitGraph(dirname(String(mine.commonDir)), head, older);

  const env = pinnedEnv(mine, h.deps.env);
  const parsed = await run(['log', '-1', '--format=%T', head], {
    cwd: mine.root,
    env,
  });
  assert.equal(parsed.trim(), tree);
});

it('reads the objects in the diff repository', async t => {
  const { repo, head, tree, blob } = await fixture(t);
  const home = await mkdtemp(join(tmpdir(), 'vespiary-home-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const deps = { git: createSourceGit(), paths: { home } };
  const plain = await plainGitDir(deps, 'p', join(repo, '.git', 'objects'));

  const parsed = await runPlain(deps, plain, [
    'log',
    '-1',
    '--format=%T',
    head,
  ]);
  assert.equal(parsed.trim(), tree);
  const content = await runPlain(deps, plain, ['cat-file', 'blob', blob]);
  assert.equal(content, 'real();\n');
});

it('reads the objects in the Git of a job, check or review', async t => {
  const { repo, head, tree, blob } = await fixture(t);
  const env = {
    ...gitEnvironmentFrom(process.env),
    ...gitConfigEnv(workspaceConfig(repo)),
  };
  /**
   * @param {string[]} args - Git command
   * @returns {string} What Git printed
   */
  const own = args =>
    execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' });

  assert.equal(own(['log', '-1', '--format=%T', head]).trim(), tree);
  assert.equal(own(['cat-file', 'blob', blob]), 'real();\n');
});

it('lets a writing job keep the multi-pack-index true to the packs', async t => {
  const repo = await createSourceRepo();
  t.after(() => rm(repo, { recursive: true, force: true }));
  git(repo, ['repack', '-adq']);
  git(repo, ['multi-pack-index', 'write']);
  git(repo, ['commit', '-q', '--allow-empty', '-m', 'More']);
  const env = {
    ...gitEnvironmentFrom(process.env),
    ...gitConfigEnv(workspaceConfig(repo, true)),
  };

  execFileSync('git', ['repack', '-adq'], { cwd: repo, env });

  const { status, stderr } = spawnSync('git', ['multi-pack-index', 'verify'], {
    cwd: repo,
    encoding: 'utf8',
  });
  assert.equal(status, 0, stderr);
});

it('exports the files of the reviewed commit', async t => {
  const sandbox = await reviewSandbox(t);
  if (!sandbox) {
    return;
  }
  const { repo, head } = await fixture(t);
  const scratch = await mkdtemp(join(tmpdir(), 'vespiary-export-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  await mkdir(join(scratch, 'export'));

  await materialize(repo, head, scratch, process.env.PATH ?? '');
  const app = await readFile(join(scratch, 'export', 'app.js'), 'utf8');
  assert.equal(app, 'real();\n');
});

it('reads the objects in any Git in the review export', async t => {
  const sandbox = await reviewSandbox(t);
  if (!sandbox) {
    return;
  }
  const { repo, head, tree, blob } = await fixture(t);
  const scratch = await mkdtemp(join(tmpdir(), 'vespiary-export-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const root = join(scratch, 'export');
  await mkdir(root);
  const path = process.env.PATH ?? '';
  await materialize(repo, head, scratch, path);
  const attempt = /** @type {WrapperRun} */ (
    /** @type {unknown} */ ({
      spec: {
        cwd: root,
        review: { root: repo, commit: head, instructions: [] },
      },
      files: { scratch },
      env: { PATH: path },
    })
  );

  await settleExport(attempt);

  // Without the reviewer's environment
  const env = { PATH: path, HOME: scratch, GIT_CONFIG_NOSYSTEM: '1' };
  /**
   * @param {string[]} args - Git command
   * @returns {string} What Git printed
   */
  const plain = args =>
    execFileSync('git', args, { cwd: root, env, encoding: 'utf8' });
  assert.equal(plain(['log', '-1', '--format=%T', head]).trim(), tree);
  assert.equal(plain(['cat-file', 'blob', blob]), 'real();\n');
});

it('reads the objects in a pre-push hook', async t => {
  const sandbox = await reviewSandbox(t);
  if (!sandbox) {
    return;
  }
  const { repo, head, tree, blob } = await fixture(t);
  const home = await mkdtemp(join(tmpdir(), 'vespiary-hook-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const log = await open(join(home, 'log'), 'w');
  t.after(() => log.close());
  /** @type {Pick<Supervisor, 'run' | 'kill' | 'reason'>} */
  const supervisor = {
    reason: 'exit',
    kill: () => {},
    run: async (command, args, options) => {
      const { status } = spawnSync(command, args, options);
      return { code: status, signal: null, spawnError: null };
    },
  };
  const hook = {
    command: [
      'sh',
      '-c',
      `git log -1 --format=%T ${head} && git cat-file blob ${blob}`,
    ],
    cwd: '.',
    timeoutSeconds: 60,
    failure: /** @type {const} */ ('block'),
  };
  // Only what running a hook reads
  const spec = /** @type {LaunchSpec} */ (
    /** @type {unknown} */ ({ shared: true, cwd: repo, prePush: [hook] })
  );

  const problem = await runGitHooks(spec, supervisor, log, process.env);
  const said = await readFile(join(home, 'log'), 'utf8');
  assert.equal(problem, null, `${problem}\n${said}`);
  assert.ok(said.includes(`${tree}\nreal();\n`), said);
});

it('checks the names of every commit a push brings', async t => {
  await using db = await createTestServices();
  const { services } = db;
  const { id } = await services.people.create({
    name: 'Alice',
    roles: ['owner'],
  });
  const mine = services.git.of(id);
  const account = await mine.createAccount({
    label: 'w',
    host: 'github.com',
    hostType: 'github',
    method: 'token',
    secret: 'fake-login',
  });
  await mine.recordAccountCheck(account.id, {
    check: { status: 'ok', at: 1, detail: 'ok' },
    emails: ['alice@example.org'],
  });
  const host = await createSourceRepo();
  t.after(() => rm(host, { recursive: true, force: true }));
  const repo = `${host}-clone`;
  git(host, ['clone', '-q', `file://${host}`, repo]);
  t.after(() => rm(repo, { recursive: true, force: true }));
  const base = git(repo, ['rev-parse', 'HEAD']);
  git(repo, [
    'commit',
    '-q',
    '--allow-empty',
    '--author=Alice <alice@example.org>',
    '-m',
    'Theirs',
  ]);
  git(repo, ['commit', '-q', '--allow-empty', '-m', 'Top']);
  const head = git(repo, ['rev-parse', 'HEAD']);
  await shortCommitGraph(repo, head, base);

  await assert.rejects(
    assertNames(
      { cwd: repo, env: gitEnvironmentFrom(process.env) },
      { services, identity: { email: 'bot@example.org' } },
      { head, tips: [base], reviewed: [] }
    ),
    /Alice/
  );
});
