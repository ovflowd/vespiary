/** @import { FinalizeResult } from '#executor/types.d.ts' */
/** @import { Project } from '#services/models.d.ts' */

import assert from 'node:assert/strict';
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';

import { runCommand } from '#core/process.mjs';
import {
  jailHome,
  jailJob,
  knowsOptional,
  runInside,
  SECRET,
} from '#executor/__tests__/fixtures/jail-home.mjs';
import { runGit } from '#executor/git.mjs';
import { pinnedEnv } from '#executor/workspace-context.mjs';
import { git } from '#test/executor.mjs';

import { assertFixed, fixedFile } from '../fixed.mjs';
import { copyChecked, expanded, fileSettings } from '../settings.mjs';

/** @import { FinalizeInput, Workspace } from '#executor/types.d.ts' */

/** @typedef {NonNullable<Awaited<ReturnType<typeof jailHome>>>} Home */

/**
 * Ends a job that left its work uncommitted.
 *
 * @param {Home} h - Workspaces
 * @param {Workspace} workspace - The checkout
 * @param {string} id - The job
 * @returns {Promise<FinalizeResult>}
 */
const finish = (h, workspace, id) =>
  h.manager.finalize(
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

/**
 * @param {string} root - A checkout
 * @returns {string[]} The files of its last commit
 */
const committed = root =>
  git(root, ['ls-tree', '-r', '--name-only', 'HEAD']).split('\n');

/**
 * A project that is a folder of the owner.
 *
 * @param {Home} h - Workspaces
 * @returns {Project}
 */
const folderProject = h =>
  /** @type {typeof h.project} */ ({
    ...h.project,
    id: 'p_folder',
    name: 'folder',
    sourceKind: 'path',
  });

describe('the ignore and attributes files of the user', () => {
  it('count in the jail, at their usual place and at another', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const settings = join(h.home, '.config/git');
    await mkdir(settings, { recursive: true, mode: 0o700 });
    await writeFile(join(settings, 'ignore'), '*.private\n');
    await writeFile(join(settings, 'attributes'), '*.txt -text\n');
    const first = await h.prepare('j_first');
    await writeFile(join(first.root, 'login.private'), 'made-up\n');
    await writeFile(join(first.root, 'work'), 'work\n');
    const done = await finish(h, first, 'j_first');
    assert.equal(done.error, null);
    const files = committed(first.root);
    assert.ok(files.includes('work'));
    assert.ok(!files.includes('login.private'), files.join(' '));

    await mkdir(join(h.home, 'shared'), { mode: 0o700 });
    await writeFile(join(h.home, 'shared/ignore'), '*.other\n');
    await symlink(join(h.home, 'shared/ignore'), join(h.home, 'linked'));
    await writeFile(
      join(h.home, '.gitconfig'),
      '[core]\n\texcludesFile = ~/linked\n\tautocrlf = input\n'
    );
    const second = await h.prepare('j_second');
    for (const name of ['a.private', 'b.other', 'c.txt', 'd.md']) {
      await writeFile(join(second.root, name), 'work\r\n');
    }
    await finish(h, second, 'j_second');
    assert.deepEqual(
      committed(second.root).filter(name => /^[a-d]\./.test(name)),
      ['a.private', 'c.txt', 'd.md']
    );
    // `git show` of the test helper trims the end of a line.
    const sizes = git(second.root, ['ls-tree', '-l', 'HEAD', 'c.txt', 'd.md']);
    assert.match(sizes, / 6\tc\.txt\n.* 5\td\.md$/s);
  });

  it('lose the write access of others in the home, also behind a link', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const mine = await h.prepare('j_mine');
    const settings = join(h.home, 'dotfiles/git');
    await mkdir(settings, { recursive: true });
    await mkdir(join(h.home, '.config'), { recursive: true });
    await symlink(settings, join(h.home, '.config/git'));
    const ignore = join(settings, 'ignore');
    await writeFile(ignore, '*.private\n');
    for (const path of [join(h.home, '.config'), dirname(settings), settings]) {
      await chmod(path, 0o775);
    }
    await chmod(ignore, 0o664);
    await writeFile(join(mine.root, 'login.private'), 'made-up\n');
    const options = { cwd: mine.root, env: pinnedEnv(mine, h.deps.env) };
    const { code, stdout } = await runGit(['status', '--short'], options);
    assert.equal(code, 0);
    assert.equal(stdout, '');
    for (const path of [join(h.home, '.config'), settings, ignore]) {
      const { mode } = await stat(path);
      assert.equal(mode & 0o022, 0, path);
    }
  });

  /**
   * The home, and how the name of a file in it starts.
   *
   * @type {Record<string, (dir: string) => [home: string, start: string]>}
   */
  const WRITTEN = {
    'with a slash at its end': dir => [`${dir}/home/`, `${dir}/home`],
    'with two slashes': dir => [`${dir}//home`, `${dir}/home`],
    'with a dot': dir => [`${dir}/./home`, `${dir}/home`],
    'by a way back': dir => [`${dir}/home/../home`, `${dir}/home`],
    'plainly, and the file by a way back': dir => [
      `${dir}/home`,
      `/etc/..${dir}/home/none/..`,
    ],
  };
  for (const [how, write] of Object.entries(WRITTEN)) {
    it(`lose it in a home that is written ${how}, and nothing above does`, async t => {
      const dir = await mkdtemp(join(tmpdir(), 'vsp-home-'));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const folder = join(dir, 'home/.config/git');
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, 'ignore'), '');
      const places = [dir, join(dir, 'home'), dirname(folder), folder];
      for (const place of places) {
        await chmod(place, 0o775);
      }
      const [home, start] = write(dir);
      const { href } = new URL('../fixed.mjs', import.meta.url);
      const script = `import { takeWrites } from '${href}';
await takeWrites(...process.argv.slice(1, 3));
await takeWrites(process.argv[1], process.argv[2] + '-is-not-there');`;
      // In a process of its own, which ends even if the walk does not.
      const { code } = await runCommand(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          script,
          home,
          `${start}/.config/git/ignore`,
        ],
        { timeoutMs: 10_000 }
      );
      assert.equal(code, 0, 'it did not end in time');
      const modes = [];
      for (const place of places) {
        const { mode } = await stat(place);
        modes.push((mode & 0o777).toString(8));
      }
      assert.deepEqual(modes, ['775', '775', '755', '755']);
    });
  }

  it('show no other file of the user', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const mine = await h.prepare('j_mine');
    const settings = join(h.home, '.config/git');
    await mkdir(settings, { recursive: true, mode: 0o700 });
    const key = join(h.home, 'master.key');
    const look = () => runInside(h.deps, mine, `cat '${key}' 2>&1 || true`);
    for (const name of ['ignore', 'attributes']) {
      const place = join(settings, name);
      await symlink(join(h.home, 'one'), place);
      await symlink(key, join(h.home, 'one'));
      await assert.rejects(
        runGit(['status'], {
          cwd: mine.root,
          env: pinnedEnv(mine, h.deps.env),
        }),
        /master\.key, which core\.\w+ names, needs/
      );
      await rm(place);
      await rm(join(h.home, 'one'));
    }
    const config = join(h.home, '.gitconfig');
    await writeFile(config, `[core]\n\tattributesFile = ${key}\n`);
    // Settings read a moment ago count for some seconds.
    let again;
    try {
      await h.prepare('j_again');
    } catch (error) {
      again = { stdout: String(error) };
    }
    if (!again) {
      again = await look();
    }
    assert.doesNotMatch(again.stdout, new RegExp(SECRET));
  });

  it('are found like the kernel finds them, but not through what jobs made', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'vsp-fixed-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await mkdir(join(dir, 'a/deep'), { recursive: true });
    await writeFile(join(dir, 'a/ignore'), 'x\n');
    await symlink('../b', join(dir, 'a/link'));
    await symlink('a/ignore', join(dir, 'b'));
    await symlink('a/deep', join(dir, 'down'));
    const real = await realpath(join(dir, 'a/ignore'));
    for (const path of ['a/link', 'down/../ignore', 'a//./ignore']) {
      const { file } = await fixedFile(`${dir}/${path}`);
      assert.equal(file, real, path);
    }
    for (const path of [join(dir, 'a/none/deeper'), '/dev/null']) {
      const none = await fixedFile(path);
      assert.deepEqual(none, { file: null });
    }
    await symlink('round', join(dir, 'round'));
    await assert.rejects(fixedFile(join(dir, 'round')), /too many links/);

    // Until it is known who jobs run as, any other user can be the one.
    const { getuid } = process;
    const me = Number(getuid?.());
    process.getuid = () => me + 1;
    t.after(() => {
      process.getuid = getuid;
    });
    const unknown = await fixedFile(join(dir, 'a/link'));
    assert.ok(unknown.foreign);
    const theirs = await fixedFile(join(dir, 'a/link'), { owner: me });
    assert.equal(theirs.file, real);
    // In the home nobody else counts.
    const home = dirname(dirname(real));
    const inHome = await fixedFile(join(home, 'a/link'), { owner: me, home });
    assert.ok(inHome.foreign);
  });

  it('reach the jail as a copy of what was checked', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const mine = await h.prepare('j_mine');
    const settings = join(h.home, '.config/git');
    await mkdir(settings, { recursive: true, mode: 0o700 });
    const ignore = join(settings, 'ignore');
    await writeFile(ignore, '*.private\n', { mode: 0o600 });
    const seen = await runInside(
      h.deps,
      mine,
      `cat '${ignore}' 2>&1; git config --get core.excludesFile | xargs cat`
    );
    assert.match(seen.stdout, /No such file or directory\n\*\.private\n$/);

    const info = await stat(ignore);
    await rename(ignore, `${ignore}.old`);
    await symlink(join(h.home, 'master.key'), ignore);
    const folder = join(h.home, 'git');
    await assert.rejects(copyChecked(ignore, info, folder), /changed while/);
    await rm(ignore);
    await writeFile(ignore, SECRET);
    await assert.rejects(copyChecked(ignore, info, folder), /changed while/);
    const large = join(settings, 'large-ignore');
    await writeFile(large, 'x'.repeat(1024 * 1024 + 1));
    const size = await stat(large);
    await assert.rejects(copyChecked(large, size, folder), /larger than 1 MiB/);
    // A file system can give less than a file has.
    const handle = await open(`${ignore}.old`);
    await handle.close();
    const files = Object.getPrototypeOf(handle);
    const { read } = files;
    /**
     * @this {typeof handle}
     * @param {Buffer} buffer - Where it goes
     * @returns {ReturnType<typeof handle.read>} The first bytes
     */
    function readLess(buffer) {
      return read.call(this, buffer, 0, 3, 0);
    }
    t.mock.method(files, 'read', readLess);
    await assert.rejects(
      copyChecked(`${ignore}.old`, info, folder),
      /changed while/
    );
    t.mock.restoreAll();
    const copy = await copyChecked(`${ignore}.old`, info, folder);
    const text = await readFile(copy, 'utf8');
    assert.equal(text, '*.private\n');

    // Something else has the name of the copy.
    await rm(copy);
    await symlink(join(h.home, 'master.key'), copy);
    await chmod(folder, 0o2775);
    await copyChecked(`${ignore}.old`, info, folder);
    const again = await lstat(copy);
    await writeFile(copy, '*.changed\n');
    await copyChecked(`${ignore}.old`, info, folder);
    const same = await readFile(copy, 'utf8');
    assert.equal(same, '*.private\n');
    assert.ok(again.isFile());
    const { mode } = await stat(folder);
    assert.equal(mode & 0o777, 0o700);
    const key = await readFile(join(h.home, 'master.key'), 'utf8');
    assert.match(key, new RegExp(SECRET));
  });

  it('count with a second name if everybody may read them', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const mine = await h.prepare('j_mine');
    const settings = join(h.home, '.config/git');
    await mkdir(settings, { recursive: true, mode: 0o700 });
    const ignore = join(settings, 'ignore');
    await writeFile(ignore, '*.private\n', { mode: 0o644 });
    await link(ignore, join(h.home, 'backup'));
    await writeFile(join(mine.root, 'login.private'), 'made-up\n');
    const options = { cwd: mine.root, env: pinnedEnv(mine, h.deps.env) };
    const { stdout } = await runGit(['status', '--short'], options);
    assert.equal(stdout, '');
    await chmod(ignore, 0o600);
    await assert.rejects(runGit(['status'], options), /has a second name/);
  });

  it('are found with the name of a user in front, and switched off with /dev/null', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const { username, homedir: own } = userInfo();
    const value = `~${username}/no-such-ignore`;
    const named = await expanded(value, h.deps.env);
    assert.equal(named, join(own, 'no-such-ignore'));
    const short = await expanded('~/ignore', h.deps.env);
    assert.equal(short, join(h.home, 'ignore'));
    await writeFile(
      join(h.home, '.gitconfig'),
      '[core]\n\texcludesFile = /dev/null\n\tattributesFile = /dev/null\n'
    );
    const { read } = await fileSettings(h.deps.env, join(h.home, 'git'));
    assert.deepEqual(read, []);
  });

  it('count when the setting calls them optional', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    if (!knowsOptional()) {
      t.skip('this Git does not know optional files');
      return;
    }
    const settings = join(h.home, '.config/git');
    await mkdir(settings, { recursive: true, mode: 0o700 });
    await writeFile(join(settings, 'ignore'), '*.usual\n');
    await writeFile(join(h.home, 'ignore'), '*.private\n', { mode: 0o600 });
    await writeFile(join(h.home, 'attributes'), '*.txt -text\n');
    /** @param {string} id - Job
     * @param {string[]} lines - The user's settings for `[core]`
     * @param {string} [inside] - An ignore file in the checkout
     * @returns {Promise<string>}
     */
    const left = async (id, lines, inside) => {
      await writeFile(
        join(h.home, '.gitconfig'),
        `[core]\n\tautocrlf = input\n${lines.join('\n')}\n`
      );
      const work = await h.prepare(id);
      for (const name of ['a.private', 'b.usual', 'c.txt']) {
        await writeFile(join(work.root, name), 'work\r\n');
      }
      if (inside) {
        await writeFile(join(work.root, 'inside'), inside);
      }
      const done = await finish(h, work, id);
      assert.equal(done.error, null);
      const names = committed(work.root).filter(name => /^[a-c]\./.test(name));
      const size = git(work.root, ['cat-file', '-s', 'HEAD:c.txt']);
      return `${names.join(' ')}, ${size} bytes`;
    };
    const there = await left('j_there', [
      'excludesFile = :(optional)~/ignore',
      'attributesFile = :(optional)~/attributes',
    ]);
    assert.equal(there, 'b.usual c.txt, 6 bytes');
    // Without the file it is as if nothing was set, an earlier one included.
    const without = await left('j_without', [
      'excludesFile = ~/ignore',
      'excludesFile = :(optional)~/none',
      'attributesFile = ~/attributes',
      'attributesFile = :(optional)~/none',
    ]);
    assert.equal(without, 'a.private c.txt, 5 bytes');
    // Git looks for a name without a full path where it runs.
    const inside = await left(
      'j_inside',
      ['excludesFile = :(optional)inside'],
      '*.private\n'
    );
    assert.equal(inside, 'b.usual c.txt, 5 bytes');
  });

  it('are named by the value of the setting alone', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const mine = await h.prepare('j_mine');
    const other = '[vespiary]\n\tpath = /elsewhere\n';
    await writeFile(join(h.home, '.gitconfig'), other);
    await writeFile(join(mine.root, 'settings'), other);
    git(mine.root, ['config', 'vespiary.path', '/elsewhere']);
    const env = {
      ...pinnedEnv(mine, h.deps.env),
      GIT_DIR: String(mine.commonDir),
      GIT_CONFIG_GLOBAL: join(mine.root, 'settings'),
      GIT_CONFIG_PARAMETERS: "'vespiary.path'='/elsewhere'",
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'vespiary.path',
      GIT_CONFIG_VALUE_0: '/elsewhere',
      GIT_EXEC_PATH: mine.root,
      GIT_TRACE: join(mine.root, 'trace'),
    };
    const path = await expanded('~/ignore', env);
    assert.equal(path, join(h.home, 'ignore'));
    const trace = await lstat(env.GIT_TRACE).catch(() => null);
    assert.equal(trace, null);
    // Nor does it matter that Git could not read the user's settings.
    await writeFile(join(h.home, '.gitconfig'), '[unfinished\n');
    const prefix = await expanded('%(prefix)/ignore', env);
    assert.match(String(prefix), /^\/(?:.+\/)?ignore$/);
  });

  it('are refused where jobs could put another file', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const mine = await h.prepare('j_mine');
    const settings = join(h.root, '..', `${h.home.split('/').at(-1)}-settings`);
    await mkdir(settings, { mode: 0o700 });
    t.after(() => rm(settings, { recursive: true, force: true }));
    await writeFile(join(settings, 'ignore'), '*.private\n');
    await writeFile(
      join(h.home, '.gitconfig'),
      `[core]\n\texcludesFile = ${settings}/ignore\n`
    );
    await chmod(settings, 0o770);
    const options = { cwd: mine.root, env: pinnedEnv(mine, h.deps.env) };
    await assert.rejects(
      runGit(['status'], options),
      /can be changed by its group/
    );
    await chmod(settings, 0o700);
    const { code } = await runGit(['status'], options);
    assert.equal(code, 0);
  });

  it('come from the settings of a project folder first, with what those include', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const shared = join(h.home, '..', `${h.home.split('/').at(-1)}-shared`);
    await mkdir(shared);
    t.after(() => rm(shared, { recursive: true, force: true }));
    await writeFile(join(h.home, '.gitconfig'), '[core]\n\tautocrlf = input\n');
    await writeFile(join(shared, 'ignore'), '*.tmp\n');
    await writeFile(
      join(shared, 'config'),
      `[core]\n\texcludesFile = ${shared}/ignore\n\tautocrlf = false\n`
    );
    git(h.root, ['config', 'include.path', join(shared, 'config')]);

    const work = await h.manager.prepare(jailJob('j_folder'), folderProject(h));
    await writeFile(join(work.root, 'left.tmp'), 'left\n');
    await writeFile(join(work.root, 'file'), 'work\r\n');
    const done = await finish(h, work, 'j_folder');
    assert.equal(done.error, null);
    const files = committed(work.root);
    assert.ok(!files.includes('left.tmp'), files.join(' '));
    assert.match(
      git(work.root, ['ls-tree', '-l', 'HEAD', 'file']),
      / 6\tfile$/
    );

    await chmod(join(shared, 'config'), 0o666);
    const options = { cwd: h.root, env: h.deps.env };
    await assert.rejects(runGit(['status'], options), /can be changed/);
    await chmod(join(shared, 'config'), 0o644);
    git(h.root, ['config', 'includeIf.onbranch:main.path', '/nonexistent']);
    await assert.rejects(runGit(['status'], options), /includeIf/);
  });
});

it('closes a folder that jobs could put a link in, and shows no link', async t => {
  const h = await jailHome(t);
  if (!h) {
    return;
  }
  const mine = await h.prepare('j_mine');
  const env = pinnedEnv(mine, h.deps.env);
  const parent = join(mine.root, '..');
  const look = () => runGit(['status'], { cwd: mine.root, env });
  await chmod(parent, 0o2775);
  const { code } = await look();
  assert.equal(code, 0);
  const { mode } = await stat(parent);
  assert.equal(mode & 0o022, 0);

  // As if another user had made the link while the folder was open.
  await rename(mine.root, `${mine.root}.old`);
  await symlink(h.home, mine.root);
  const { getuid } = process;
  const me = Number(getuid?.());
  t.after(() => {
    process.getuid = getuid;
  });
  const place = { tree: mine.root, cwd: mine.root };
  await assertFixed([h.paths], place);
  process.getuid = () => me + 1;
  await assert.rejects(
    assertFixed([h.paths], place),
    /is a link that a job made/
  );
});
