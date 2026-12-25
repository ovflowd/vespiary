import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmod,
  copyFile,
  cp,
  link,
  lstat,
  mkdir,
  mkdtempDisposable,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { createPaths } from '#core/paths.mjs';
import { dropJail } from '#executor/git-jail.mjs';
import { gitEnv } from '#executor/git.mjs';
import { lockDown } from '#executor/repo-guard.mjs';
import { createWorkspaceContext } from '#executor/workspace-context.mjs';
import { mockScratchParents } from '#git/__tests__/git-scratch.mjs';
import { useTestJail } from '#test/git-jail.mjs';
import {
  createFakeRemote,
  FAKE_PRIVATE_KEY,
  fakeRemote,
} from '#test/remote.mjs';

import { SNAPSHOT_INDEX_PREFIX } from '../constants.mjs';
import { createSourceGit } from '../git.mjs';
import { pullSnapshot } from '../snapshot.mjs';

const git = createSourceGit();

/** A loop that keeps trying to make a folder at the path it is given. */
const KEEP_MAKING = `
  const { mkdirSync } = require('node:fs');
  for (;;) {
    try {
      mkdirSync(process.argv[1]);
    } catch {}
  }
`;

/**
 * A file project that was pulled once: its server folder, its snapshot
 * repository and the input of the next pull.
 *
 * @param {AsyncDisposableStack} stack - Removes the folders at the end
 * @param {string} [home] - A Vespiary home that is there already
 * @returns {Promise<{ site: string, gitDir: string, base: string, input: import('../types.d.ts').PullInput }>}
 * The project
 */
const pulledProject = async (stack, home) => {
  const server = await createFakeRemote();
  stack.use(server);
  const base = { path: home ?? '' };

  if (!home) {
    const made = await mkdtempDisposable(join(tmpdir(), 'snap-'));
    stack.use(made);
    base.path = made.path;
  }

  const site = join(server.dir, 'site');
  await mkdir(join(site, 'css'), { recursive: true });
  await writeFile(join(site, 'index.html'), '<h1>hi</h1>\n');
  await writeFile(join(site, 'css', 'site.css'), 'body{}\n');
  await writeFile(join(site, 'old.txt'), 'old\n');
  const repoDir = createPaths(base.path).repo('site');
  const input = {
    home: base.path,
    project: 'site',
    repoDir,
    remote: fakeRemote({ kind: 'sftp', root: 'site' }),
    credentials: { privateKey: FAKE_PRIVATE_KEY },
    tools: server.tools,
    git,
    force: true,
    clock: { now: () => Date.now() },
  };
  await pullSnapshot(input);

  return { site, gitDir: join(repoDir, '.git'), base: base.path, input };
};

/**
 * The files of a commit.
 *
 * @param {string} repoDir - The repository
 * @param {string} commit - The commit
 * @returns {Promise<string[]>} Their paths, as Git quotes them
 */
const filesOf = async (repoDir, commit) => {
  const out = await git.run(['ls-tree', '-r', '--name-only', commit], {
    cwd: repoDir,
  });

  return out.trim().split('\n');
};

/**
 * The daemon's own folders for the index in a Git folder.
 *
 * @param {string} gitDir - The Git folder
 * @returns {Promise<string[]>} Their paths
 */
const indexFolders = async gitDir => {
  const names = await readdir(gitDir);

  return names
    .filter(name => name.startsWith(SNAPSHOT_INDEX_PREFIX))
    .map(name => join(gitDir, name));
};

/**
 * Pulls after the server changed, and checks that the snapshot holds what
 * the server holds and that the pull left no lock behind.
 *
 * @param {{ site: string, gitDir: string, input: import('../types.d.ts').PullInput }} project
 * - The project
 * @returns {Promise<string>} The snapshot's commit
 */
const pullsAgain = async ({ site, gitDir, input }) => {
  const stamp = `${Date.now()} ${Math.random()}\n`;
  await writeFile(join(site, 'new.txt'), stamp);
  await rm(join(site, 'old.txt'), { force: true });
  const { commit } = await pullSnapshot(input);
  const files = await filesOf(input.repoDir, commit);
  assert.deepEqual(files, ['css/site.css', 'index.html', 'new.txt']);
  const at = { cwd: input.repoDir };
  const added = await git.run(['show', `${commit}:new.txt`], at);
  assert.equal(added, stamp);
  const page = await git.run(['show', `${commit}:index.html`], at);
  assert.equal(page, '<h1>hi</h1>\n');
  const folders = await indexFolders(gitDir);
  assert.equal(folders.length, 1);
  const entries = await readdir(folders[0]);
  assert.deepEqual(entries, ['index']);

  return commit;
};

describe('the index of a pull', () => {
  it('pulls when a folder with files is at the index of the Git folder', async () => {
    await using stack = new AsyncDisposableStack();
    const project = await pulledProject(stack);
    const index = join(project.gitDir, 'index');
    await rm(index, { force: true });
    await mkdir(join(index, 'deep'), { recursive: true });
    await writeFile(join(index, 'deep', 'file'), 'x');
    await pullsAgain(project);
    await pullsAgain(project);
    const kept = await readFile(join(index, 'deep', 'file'), 'utf8');
    assert.equal(kept, 'x');
  });

  it('pulls when a link is at the index of the Git folder, and leaves its target alone', async () => {
    await using stack = new AsyncDisposableStack();
    const project = await pulledProject(stack);
    const index = join(project.gitDir, 'index');
    const target = join(project.base, 'elsewhere');
    await writeFile(target, 'keep\n');

    for (const to of [target, join(project.base, 'missing')]) {
      await rm(index, { force: true });
      await symlink(to, index);
      await pullsAgain(project);
    }

    const kept = await readFile(target, 'utf8');
    assert.equal(kept, 'keep\n');
    const names = await readdir(project.base);
    assert.ok(!names.some(name => name.startsWith('missing')));
  });

  it('pulls whatever is at the index lock of the Git folder', async () => {
    await using stack = new AsyncDisposableStack();
    const project = await pulledProject(stack);
    const lock = join(project.gitDir, 'index.lock');
    await mkdir(join(lock, 'deep'), { recursive: true });
    await pullsAgain(project);
    await rm(lock, { recursive: true });
    await symlink(join(project.base, 'missing'), lock);
    await pullsAgain(project);
    await rm(lock);
    await link(join(project.gitDir, 'HEAD'), lock);
    await pullsAgain(project);
    await rm(lock);
    await writeFile(lock, '');
    await pullsAgain(project);
    const head = await readFile(join(project.gitDir, 'HEAD'), 'utf8');
    assert.equal(head, 'ref: refs/heads/vespiary/source\n');
  });

  it('pulls three times while a process keeps trying to put a folder there', async () => {
    await using stack = new AsyncDisposableStack();
    const project = await pulledProject(stack);
    await rm(join(project.gitDir, 'index'), { force: true });
    const child = spawn(
      process.execPath,
      ['-e', KEEP_MAKING, join(project.gitDir, 'index')],
      { stdio: 'ignore' }
    );
    await once(child, 'spawn');

    try {
      await pullsAgain(project);
      await pullsAgain(project);
      await pullsAgain(project);
    } finally {
      child.kill('SIGKILL');
      await once(child, 'close');
    }
  });

  it('holds what the server holds when the index of the Git folder is rewritten between its steps', async () => {
    await using stack = new AsyncDisposableStack();
    const project = await pulledProject(stack);
    const { base, gitDir, input } = project;
    const other = join(base, 'other.html');
    const staged = join(base, 'staged');
    await writeFile(other, 'not what the server holds\n');
    const at = { cwd: input.repoDir, env: { GIT_INDEX_FILE: staged } };
    const blob = await git.run(['hash-object', '-w', '--', other], at);
    const entry = `100644,${blob.trim()},index.html`;
    await git.run(['update-index', '--add', '--cacheinfo', entry], at);
    await git.run(['update-index', '--assume-unchanged', 'index.html'], at);
    const rewriting = {
      ...git,
      /** @type {typeof git.run} */
      run: async (args, options) => {
        await copyFile(staged, join(gitDir, 'index'));
        const out = await git.run(args, options);

        return out;
      },
    };
    await pullsAgain({ ...project, input: { ...input, git: rewriting } });
  });

  it('starts anew when a stopped Git left a lock or half an index in its folder', async () => {
    await using stack = new AsyncDisposableStack();
    const project = await pulledProject(stack);
    const [folder] = await indexFolders(project.gitDir);
    await writeFile(join(folder, 'index.lock'), '');
    await writeFile(join(folder, 'index'), 'DIRC');
    await pullsAgain(project);
  });

  it('keeps its folder closed, and makes a new one when it was opened', async () => {
    await using stack = new AsyncDisposableStack();
    const project = await pulledProject(stack);
    const [first] = await indexFolders(project.gitDir);
    const made = await lstat(first);
    assert.equal(made.mode & 0o077, 0);
    await pullsAgain(project);
    const [same] = await indexFolders(project.gitDir);
    assert.equal(same, first);

    await chmod(first, 0o2770);
    await mkdir(join(first, 'index.lock'));
    await pullsAgain(project);
    const [second] = await indexFolders(project.gitDir);
    assert.notEqual(second, first);
    const info = await lstat(second);
    assert.equal(info.mode & 0o077, 0);
  });

  it('follows no link and uses no file with the name of its folder', async () => {
    await using stack = new AsyncDisposableStack();
    const project = await pulledProject(stack);
    const [folder] = await indexFolders(project.gitDir);
    await rm(folder, { recursive: true });
    const elsewhere = join(project.base, 'elsewhere');
    await mkdir(elsewhere, { mode: 0o700 });
    const planted = join(project.gitDir, `${SNAPSHOT_INDEX_PREFIX}-`);
    await symlink(elsewhere, `${planted}link`);
    await writeFile(`${planted}file`, '');
    await writeFile(join(project.site, 'new.txt'), 'new\n');
    const { commit } = await pullSnapshot(project.input);
    const files = await filesOf(project.input.repoDir, commit);
    assert.ok(files.includes('new.txt'));
    const used = await readdir(elsewhere);
    assert.deepEqual(used, []);
    const folders = await indexFolders(project.gitDir);
    assert.equal(folders.length, 3);
  });

  it('says where it may not make its folder', async t => {
    if (process.getuid?.() === 0) {
      t.skip('root may change a read-only folder');

      return;
    }

    await using stack = new AsyncDisposableStack();
    const project = await pulledProject(stack);
    const [folder] = await indexFolders(project.gitDir);
    await rm(folder, { recursive: true });
    await chmod(project.gitDir, 0o500);

    try {
      await assert.rejects(
        pullSnapshot(project.input),
        /no folder for the index of the snapshot in .*\/\.git: .*EACCES/
      );
    } finally {
      await chmod(project.gitDir, 0o700);
    }

    await pullsAgain(project);
  });
});

describe('the index of a pull where jobs have a user of their own', () => {
  it('is written by Git in its sandbox, and stays closed when the Git folder is shared', async t => {
    await mockScratchParents(t);
    await using stack = new AsyncDisposableStack();
    const base = await mkdtempDisposable(join(tmpdir(), 'snap-'));
    stack.use(base);
    const paths = createPaths(base.path);
    await useTestJail(paths);
    stack.defer(() => dropJail(paths));
    const project = await pulledProject(stack, base.path);
    const [folder] = await indexFolders(project.gitDir);
    const context = createWorkspaceContext({
      paths,
      env: gitEnv({ PATH: process.env.PATH, HOME: base.path }),
      log: createLogger({ level: 'silent' }),
      isolated: true,
    });
    await lockDown(context, project.gitDir);
    const shared = await lstat(join(project.gitDir, 'objects'));
    assert.equal(shared.mode & 0o070, 0o070);
    const info = await lstat(folder);
    assert.equal(info.mode & 0o077, 0);
    const index = await lstat(join(folder, 'index'));
    assert.equal(index.mode & 0o007, 0);
    await pullsAgain(project);
    const [same] = await indexFolders(project.gitDir);
    assert.equal(same, folder);
  });
});

describe('a snapshot made on an index of its own', () => {
  it('has the tree that Git makes of the same files from nothing', async () => {
    await using stack = new AsyncDisposableStack();
    const { site, base, input } = await pulledProject(stack);
    await rm(join(site, 'old.txt'));
    await rename(join(site, 'index.html'), join(site, 'start.html'));
    await mkdir(join(site, 'Übersicht'));
    await writeFile(
      join(site, 'Übersicht', 'preço São João 日本語.txt'),
      'ß\n'
    );
    await writeFile(join(site, 'with space & [brackets].md'), '# x\n');
    await writeFile(join(site, 'crlf.txt'), 'a\r\nb\r\n');
    await writeFile(join(site, 'large.bin'), Buffer.alloc(9 << 20, 0xa5));
    await writeFile(join(site, '.gitignore'), 'large.bin\n');
    const { commit } = await pullSnapshot(input);

    const fresh = join(base, 'fresh');
    await cp(input.repoDir, fresh, {
      recursive: true,
      filter: source => source !== join(input.repoDir, '.git'),
    });
    const at = { cwd: fresh };
    await git.run(['init', '--quiet'], at);
    await cp(
      join(input.repoDir, '.git', 'info', 'attributes'),
      join(fresh, '.git', 'info', 'attributes')
    );
    await git.run(['add', '--all', '--force', '--', '.'], at);
    const expected = await git.run(['write-tree'], at);
    const tree = await git.run(['rev-parse', `${commit}^{tree}`], {
      cwd: input.repoDir,
    });
    assert.equal(tree, expected);

    const [folder] = await indexFolders(join(input.repoDir, '.git'));
    const status = await git.run(['status', '--porcelain'], {
      cwd: input.repoDir,
      env: { GIT_INDEX_FILE: join(folder, 'index') },
    });
    assert.equal(status, '');
    const files = await filesOf(input.repoDir, commit);
    assert.ok(files.includes('start.html'));
    assert.ok(!files.includes('index.html') && !files.includes('old.txt'));
    assert.equal(files.length, 7);
  });
});
