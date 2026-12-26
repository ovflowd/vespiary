/** @import { Project } from '#services/models.d.ts' */
/** @import { Workspace } from '#executor/types.d.ts' */

import assert from 'node:assert/strict';
import fs, {
  chmod,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { describe, it } from 'node:test';

import { runCommand } from '#core/process.mjs';
import {
  jailHome,
  jailJob,
  SECRET,
} from '#executor/__tests__/fixtures/jail-home.mjs';
import { runGit } from '#executor/git.mjs';
import { git } from '#test/executor.mjs';

import { jailed } from '../index.mjs';

/** @import { TestContext } from 'node:test' */
/** @import { FinalizeInput } from '#executor/types.d.ts' */

/** @typedef {NonNullable<Awaited<ReturnType<typeof jailHome>>>} Home */

const TOP = ['rev-parse', '--show-toplevel'];

/** Names that a job can choose, and whether quotes keep one in a command. */
const NAMES = /** @type {const} */ ([
  ["it's; touch ran; '", true],
  ['$(touch ran)', true],
  ['"; touch ran; "', true],
  ['-R; touch ran', true],
  ['` or `touch ran #', false],
  [String.raw`x\'; touch ran #`, false],
  ['\ntouch ran\n', false],
  ['\u0003touch ran\r', false],
  ['\u202Etouch ran', false],
]);

/**
 * A folder beside the owner's repository.
 *
 * @param {TestContext} t - Cleanup
 * @param {Home} h - Workspaces
 * @param {string} name - What it is for
 * @returns {string}
 */
const beside = (t, h, name) => {
  const folder = `${h.root}-${name}`;
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
};

/**
 * @param {Home} h - Workspaces
 * @param {string} source - The owner's folder
 * @returns {Project}
 */
const projectAt = (h, source) =>
  /** @type {typeof h.project} */ ({
    ...h.project,
    id: `p_${basename(source)}`,
    name: basename(source),
    sourceKind: 'path',
    source,
  });

/**
 * A project of the owner that is a linked worktree: its `.git` is a file.
 *
 * @param {TestContext} t - Cleanup
 * @param {Home} h - Workspaces
 * @returns {Promise<{ folder: string; file: string; project: Project; options: { cwd: string; env: Record<string, string>; }; }>}
 */
const linkedWorktree = async (t, h) => {
  const folder = beside(t, h, 'linked');
  await mkdir(join(h.root, 'part'));
  await writeFile(join(h.root, 'part/file'), 'content\n');
  git(h.root, ['add', '-A']);
  git(h.root, ['commit', '-qm', 'part']);
  git(h.root, ['worktree', 'add', '-q', '-b', 'linked', folder]);
  await chmod(join(h.root, '.git'), 0o755);
  await chmod(folder, 0o755);

  return {
    folder,
    file: join(folder, '.git'),
    project: projectAt(h, folder),
    options: { cwd: folder, env: h.deps.env },
  };
};

/**
 * Another repository of the same owner, which no job is for.
 *
 * @param {TestContext} t - Cleanup
 * @param {Home} h - Workspaces
 * @returns {Promise<string>}
 */
const otherRepository = async (t, h) => {
  const folder = beside(t, h, 'other');
  await mkdir(folder, { mode: 0o700 });
  git(folder, ['init', '-q', '-b', 'main']);
  await writeFile(join(folder, 'private'), 'private\n');
  git(folder, ['add', '-A']);
  git(folder, ['commit', '-qm', 'private']);
  await chmod(join(folder, '.git'), 0o755);
  return folder;
};

/**
 * A job that commits its work, and its end.
 *
 * @param {Home} h - Workspaces
 * @param {typeof h.project} project - A folder of the owner
 * @param {string} id - Job
 * @returns {Promise<{ workspace: Workspace; commit: string; }>}
 */
const work = async (h, project, id) => {
  const workspace = await h.manager.prepare(jailJob(id), project);
  await writeFile(join(workspace.cwd, 'file'), `${id}\n`);
  git(workspace.root, ['add', '-A']);
  git(workspace.root, ['commit', '-qm', id]);
  const done = await h.manager.finalize(
    /** @type {FinalizeInput} */ (
      /** @type {unknown} */ ({
        workspace,
        job: jailJob(id),
        gitUser: { name: 'Vespiary', email: 'v@example.com' },
        signing: null,
        push: false,
      })
    )
  );
  assert.equal(done.error, null);
  assert.equal(
    done.commit,
    git(project.source, ['rev-parse', `vespiary/${id}`])
  );
  return { workspace, commit: done.commit };
};

describe('a project folder whose .git is a file', () => {
  it('shows the jail what was read of it, whatever is there by then', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const { folder, file, options } = await linkedWorktree(t, h);
    const text = await readFile(file, 'utf8');
    const look = ['-c', `alias.look=!cat '${file}'`, 'look'];
    const commands = await Promise.all(
      [TOP, look].map(args => jailed(args, options))
    );
    await rename(file, `${file}.old`);
    await symlink(join(h.home, 'master.key'), file);
    const said = [];
    for (const command of commands) {
      assert.ok(command);
      const { args, cwd, env } = command;
      const sources = args.filter((_arg, i) => /bind/.test(args[i - 1] ?? ''));
      assert.ok(!sources.includes(file), sources.join(' '));
      const { stdout } = await runCommand(command.command, args, { cwd, env });
      said.push(stdout);
    }
    assert.deepEqual(said, [`${folder}\n`, text]);
    assert.doesNotMatch(said.join(''), new RegExp(SECRET));
  });

  it('is refused while jobs could name another repository there, and works again once it is closed', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const { folder, file, project } = await linkedWorktree(t, h);
    const other = await otherRepository(t, h);
    const text = await readFile(file, 'utf8');
    await work(h, project, 'j_early');
    for (const [i, path] of [file, folder].entries()) {
      await writeFile(file, `gitdir: ${other}/.git\n`);
      await chmod(path, 0o775);
      await assert.rejects(
        h.manager.prepare(jailJob(`j_open${i}`), project),
        error => {
          const { message } = /** @type {Error} */ (error);
          assert.ok(message.startsWith(`${path} can be changed by`), message);
          assert.ok(message.includes(`\`chmod go-w ${path}\``), message);
          // What a job wrote there before counts once it is closed.
          // One that runs can have it open and write to it after that.
          const look = `once no job is running look with \`cat -v ${file}\``;
          assert.ok(message.includes(look), message);
          return true;
        }
      );
      await writeFile(file, text);
      await chmod(path, 0o755);
      await work(h, project, `j_shut${i}`);
    }
    // A job from before goes on in its own checkout.
    const again = await h.manager.prepare(jailJob('j_early'), project);
    assert.equal(again.created, false);
  });

  it('is refused as git makes it for a shared repository, until it is closed', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    git(h.root, ['config', 'core.sharedRepository', 'group']);
    const { file } = await linkedWorktree(t, h);
    const folder = beside(t, h, 'shared');
    git(h.root, ['worktree', 'add', '-q', '-b', 'shared', folder]);
    const { mode } = await fs.stat(folder);
    assert.equal(mode & 0o020, 0o020);
    const options = { cwd: folder, env: h.deps.env };
    await assert.rejects(runGit(TOP, options), /-shared can be changed by its/);
    for (const path of [folder, join(folder, '.git'), file]) {
      const info = await fs.stat(path);
      await chmod(path, info.mode & ~0o022);
    }
    await work(h, projectAt(h, folder), 'j_shared');
  });

  it('names no command to the owner that a name can leave', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const around = beside(t, h, 'around');
    await mkdir(around);
    const { folder } = await linkedWorktree(t, h);
    let at = folder;
    for (const [name, kept] of NAMES) {
      const named = join(around, name);
      await rename(at, named);
      at = named;
      await chmod(at, 0o775);
      let message = '';
      const options = { cwd: at, env: h.deps.env };
      await assert.rejects(runGit(TOP, options), error => {
        ({ message } = /** @type {Error} */ (error));
        return true;
      });
      assert.match(message, / can be changed by its group/);
      assert.doesNotMatch(message, /[\p{Cc}\p{Cf}]/u);
      const commands = [...message.matchAll(/`([^`]*)`/g)];
      assert.equal(commands.length, kept ? 3 : 0, message);
      for (const [, command] of commands) {
        await runCommand('/bin/sh', ['-c', command], {
          cwd: around,
          env: { PATH: process.env.PATH ?? '' },
        });
      }
      const { mode } = await fs.stat(at);
      assert.equal(mode & 0o022, kept ? 0 : 0o020, message);
    }
    const names = await readdir(around);
    assert.equal(names.length, 1);
  });

  it('is refused when it is not of the owner of its folder, or of the one it names', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const { file, options } = await linkedWorktree(t, h);
    const text = await readFile(file, 'utf8');
    const named = text.slice('gitdir: '.length).trim();
    const { lstat } = fs;
    const { getuid } = process;
    const me = Number(getuid?.());
    /** @type {Map<string, number>} */
    const owners = new Map([[file, me + 1]]);
    t.mock.method(fs, 'lstat', async (/** @type {string} */ path) => {
      const info = await lstat(path);
      info.uid = owners.get(path) ?? info.uid;
      return info;
    });
    syncBuiltinESMExports();
    t.after(() => {
      process.getuid = getuid;
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    await assert.rejects(runGit(TOP, options), /\.git belongs to another user/);

    owners.clear();
    owners.set(named, me + 2);
    process.getuid = () => me + 1;
    await assert.rejects(
      runGit(TOP, options),
      /names a Git folder of another user/
    );
  });

  it('leaves it to git to ask whose the repository is', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const { folder, options } = await linkedWorktree(t, h);
    // Git's own switch for this: nothing counts as the user's. The system config
    // is left out, as some machines call every folder safe there.
    const env = {
      ...options.env,
      GIT_TEST_ASSUME_DIFFERENT_OWNER: '1',
      GIT_CONFIG_NOSYSTEM: '1',
    };
    const asked = await runGit(TOP, { ...options, env });
    assert.match(asked.stderr, /dubious ownership/);
    await writeFile(
      join(h.home, '.gitconfig'),
      `[safe]\n\tdirectory = ${folder}\n`
    );
    const { stdout } = await runGit(TOP, { ...options, env });
    assert.equal(stdout, `${folder}\n`);
  });

  it('serves jobs and reviews, also in a part of it', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const { folder } = await linkedWorktree(t, h);
    const part = projectAt(h, join(folder, 'part'));
    const reviewBase = git(folder, ['rev-parse', 'HEAD']);
    const { workspace, commit } = await work(h, part, 'j_work');
    assert.equal(workspace.cwd, join(workspace.root, 'part'));
    const review = await h.manager.prepare(
      jailJob('j_review', {
        kind: 'review',
        mode: 'ro',
        parentId: 'j_work',
        metadata: { reviewCommit: commit, reviewBase },
      }),
      part
    );
    assert.deepEqual(review.reviewFiles, ['part/file']);
  });

  it('serves jobs in a submodule, whose file names its folder from its own', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const other = await otherRepository(t, h);
    const allowed = ['-c', 'protocol.file.allow=always'];
    git(h.root, [...allowed, 'submodule', 'add', '-q', other, 'module']);
    const folder = join(h.root, 'module');
    const text = await readFile(join(folder, '.git'), 'utf8');
    assert.equal(text, 'gitdir: ../.git/modules/module\n');
    await chmod(join(h.root, '.git/modules/module'), 0o755);
    const { workspace } = await work(h, projectAt(h, folder), 'j_module');
    assert.equal(workspace.commonDir, join(h.root, '.git/modules/module'));
  });
});

it('takes the repository of the project folder, whatever top the settings of a worktree name', async t => {
  const h = await jailHome(t);
  if (!h) {
    return;
  }
  const { folder } = await linkedWorktree(t, h);
  const other = await otherRepository(t, h);
  const common = join(h.root, '.git');
  git(h.root, ['config', 'extensions.worktreeConfig', 'true']);
  for (const [source, gitDir] of [
    [h.root, common],
    [folder, join(common, 'worktrees', basename(folder))],
  ]) {
    await writeFile(
      join(gitDir, 'config.worktree'),
      `[core]\n\tworktree = ${other}\n`
    );
    await assert.rejects(
      h.manager.prepare(jailJob('j_work'), projectAt(h, source)),
      /extensions\.worktreeConfig on/
    );
  }
});

/**
 * Ways to a repository through a folder beside it. Each makes one, and says
 * which path in that folder leads there.
 *
 * @type {Record<string, (h: Home, at: string) => Promise<{ source: string, turn: string, to?: string }>>}
 */
const WAYS = {
  'for a project folder below the top': async h => {
    const turn = join(h.root, 'open/part');
    await mkdir(turn, { recursive: true });
    await writeFile(join(turn, 'file'), 'content\n');
    git(h.root, ['add', '-A']);
    git(h.root, ['commit', '-qm', 'part']);
    return { source: turn, turn };
  },
  'for a link to the project': async (h, at) => {
    await mkdir(at);
    await symlink(h.root, join(at, 'hop'));
    await symlink(join(at, 'hop'), join(at, '../way'));
    return { source: join(at, '../way'), turn: join(at, 'hop') };
  },
  'for a .git link': async (h, at) => {
    await mkdir(at);
    await rename(join(h.root, '.git'), join(at, '../real'));
    await symlink('../real', join(at, 'hop'));
    await symlink(join(at, 'hop'), join(h.root, '.git'));
    return { source: h.root, turn: join(at, 'hop'), to: '.git' };
  },
  'for a path in a .git file': async (h, at) => {
    const source = join(at, '../linked');
    git(h.root, ['worktree', 'add', '-q', '-b', 'linked', source]);
    await chmod(source, 0o755);
    await mkdir(at);
    await symlink(h.root, join(at, 'hop'));
    await symlink('open/hop', join(at, '../way'));
    const named = join(at, '../way/.git/worktrees/linked');
    await writeFile(join(source, '.git'), `gitdir: ${named}\n`);
    return { source, turn: join(at, 'hop') };
  },
};

describe('the way to the repository of a project folder', () => {
  for (const [what, make] of Object.entries(WAYS)) {
    it(`refuses an open folder ${what}`, async t => {
      const h = await jailHome(t);
      if (!h) {
        return;
      }
      const around = beside(t, h, 'around');
      await mkdir(around, { mode: 0o755 });
      const other = await otherRepository(t, h);
      const { source, turn, to = '' } = await make(h, join(around, 'open'));
      await chmod(join(h.root, '.git'), 0o755);
      const project = projectAt(h, source);
      await chmod(dirname(turn), 0o755);
      await h.manager.prepare(jailJob('j_closed'), project);

      await chmod(dirname(turn), 0o775);
      await rename(turn, `${turn}.old`);
      await symlink(join(other, to), turn);
      await assert.rejects(
        h.manager.prepare(jailJob('j_open'), project),
        error => {
          const { message } = /** @type {Error} */ (error);
          assert.ok(message.startsWith(`${dirname(turn)} can be`), message);
          // The owner also has to look at the link.
          assert.ok(message.includes(`look with \`ls -ld ${turn}\``), message);
          return true;
        }
      );
    });
  }

  it('refuses a .git folder of another user below the top', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const part = join(h.root, 'part');
    await mkdir(part);
    git(part, ['init', '-q', '-b', 'main']);
    const { lstat } = fs;
    t.mock.method(fs, 'lstat', async (/** @type {string} */ path) => {
      const info = await lstat(path);
      info.uid += path === join(part, '.git') ? 1 : 0;
      return info;
    });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    await assert.rejects(
      h.manager.prepare(jailJob('j_added'), projectAt(h, part)),
      /part\/\.git belongs to another user/
    );
  });

  it('quotes the path in the command to run', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const { folder, file, options } = await linkedWorktree(t, h);
    const open = `${folder}-it's; touch it; '`;
    t.after(() => rm(open, { recursive: true, force: true }));
    await rename(folder, open);
    await symlink(open, folder);
    await chmod(join(open, '.git'), 0o664);
    const error = await runGit(TOP, options).catch(reason => reason);
    const [, command = ''] = /run `(chmod.*?)`/.exec(error.message) ?? [];
    await runCommand('/bin/sh', ['-c', command], {
      cwd: h.root,
      env: { PATH: process.env.PATH ?? '' },
    });
    const { mode } = await fs.stat(file);
    assert.equal(mode & 0o777, 0o644);
    await assert.rejects(fs.stat(join(h.root, 'it')), /ENOENT/);
  });
});
