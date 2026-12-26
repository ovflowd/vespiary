/** @import { Project } from '#services/models.d.ts' */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { it } from 'node:test';

import { pathExists } from '#core/file-entry.mjs';
import { git } from '#test/executor.mjs';
import { waitUntil } from '#test/wait.mjs';

import { moveEntry } from '../checkout-list.mjs';
import { runGit } from '../git.mjs';
import { createWorkspaceContext, pinnedEnv } from '../workspace-context.mjs';
import { syncClone } from '../worktree.mjs';
import { restoreBuiltinsAfter } from './fixtures/builtin-mocks.mjs';
import { clean, jailHome, jailJob } from './fixtures/jail-home.mjs';

/** @import { TestContext } from 'node:test' */
/** @typedef {NonNullable<Awaited<ReturnType<typeof jailHome>>>} Home */

/**
 * @param {string} common - A shared Git folder
 * @returns {string}
 */
const listOf = common => join(common, 'worktrees');

/**
 * Gives Git's own maintenance something to do. It counts the loose objects in
 * one folder, `17`.
 *
 * @param {string} repo - A repository
 * @returns {Promise<string[]>} The objects, which it packs
 */
const makeWork = async repo => {
  git(repo, ['config', 'maintenance.strategy', 'gc']);
  git(repo, ['config', 'gc.auto', '1']);
  const files = [];
  for (let i = 0; files.length < 3; i += 1) {
    const text = `text ${i}`;
    const id = createHash('sha1')
      .update(`blob ${text.length}\0${text}`)
      .digest('hex');
    if (id.startsWith('17')) {
      await writeFile(join(repo, 'text'), text);
      git(repo, ['hash-object', '-w', 'text']);
      git(repo, ['update-ref', `refs/tags/${i}`, id]);
      files.push(join(repo, '.git/objects/17', id.slice(2)));
    }
  }
  await rm(join(repo, 'text'));
  return files;
};

/**
 * @param {string[]} files - What the maintenance packs
 * @returns {Promise<void>} When it did
 */
const packed = async files => {
  await waitUntil(async () => {
    const there = await Promise.all(files.map(file => pathExists(file)));
    return !there.includes(true);
  });
};

/**
 * A folder that belongs to the daemon's user, in a shared Git folder.
 *
 * @param {string} common - The shared Git folder
 * @returns {Promise<string>}
 */
const makeKept = async common => {
  const kept = join(common, 'modules/kept');
  await mkdir(kept, { recursive: true });
  await writeFile(join(kept, 'file'), 'content\n');
  await writeFile(join(kept, 'gitdir'), '/gone/checkout/.git\n');
  return kept;
};

/**
 * @param {Home} h - Workspaces
 * @param {string} kind - `a clone`, or a folder of the owner whose repository the
 * jobs share
 * @returns {Promise<Project>}
 */
const projectOf = async (h, kind) => {
  if (kind === 'a clone') {
    return h.project;
  }
  await chmod(join(h.root, '.git'), 0o755);
  await chmod(h.root, 0o755);
  return /** @type {typeof h.project} */ ({
    ...h.project,
    id: 'p_folder',
    name: 'folder',
    sourceKind: 'path',
    source: h.root,
  });
};

it('makes the list of checkouts with the clone, and keeps it without any', async t => {
  const h = await jailHome(t);
  if (!h) {
    return;
  }
  const context = createWorkspaceContext(h.deps);
  const repoDir = await syncClone(context, h.project);
  const list = listOf(join(repoDir, '.git'));
  const first = await readdir(list);
  assert.deepEqual(first, []);

  await h.prepare('j_only');
  const report = await clean(t, h);
  assert.ok(report.actions.some(one => one.what === 'worktree' && one.done));
  const last = await readdir(list);
  assert.deepEqual(last, []);
  const { mode, uid } = await lstat(list);
  assert.equal(mode & 0o7777, 0o2770);
  assert.equal(uid, process.getuid?.());

  // A clone from before, where Git deleted the list with its last checkout.
  await rmdir(list);
  await h.prepare('j_later');
  const later = await readdir(list);
  assert.deepEqual(later, ['j_later']);
});

it('moves away what a job put in the place of the list in a clone', async t => {
  const h = await jailHome(t);
  if (!h) {
    return;
  }
  const { commonDir, root } = await h.prepare('j_first');
  const common = String(commonDir);
  // Until now, Git deleted the list with its last checkout.
  await rm(root, { recursive: true });
  await rename(listOf(common), join(h.home, 'list'));
  const loose = await makeWork(h.paths.repo('demo'));
  const before = await readdir(common);
  await symlink('.', listOf(common));

  await h.prepare('j_next');
  await packed(loose);
  const names = await readdir(common);
  assert.deepEqual(
    before.filter(name => !names.includes(name)),
    []
  );
  assert.ok(names.some(name => name.startsWith('worktrees-')));
  const checkouts = await readdir(listOf(common));
  assert.deepEqual(checkouts, ['j_next']);
});

it('refuses what a job put in the place of the list in a project folder', async t => {
  const h = await jailHome(t);
  if (!h) {
    return;
  }
  const project = await projectOf(h, 'a project folder');
  const list = listOf(join(h.root, '.git'));
  await symlink('.', list);
  await assert.rejects(
    h.manager.prepare(jailJob('j_link'), project),
    /worktrees has to be a folder of the repository's owner/
  );
  await rm(list);
  await h.manager.prepare(jailJob('j_next'), project);
  const checkouts = await readdir(list);
  assert.deepEqual(checkouts, ['j_next']);
});

for (const kind of ['a clone', 'a project folder']) {
  it(`deletes only its entry when a checkout of ${kind} is gone`, async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const project = await projectOf(h, kind);
    const work = await h.manager.prepare(jailJob('j_work'), project);
    const lost = await h.manager.prepare(jailJob('j_lost'), project);
    const common = String(work.commonDir);
    const list = listOf(common);
    const kept = await makeKept(common);
    await symlink('../modules/kept', join(list, 'j_link'));
    await symlink('../../modules/kept', join(list, 'j_lost/link'));
    await rm(lost.root, { recursive: true });
    await writeFile(join(list, 'j_work/locked'), '');
    await h.manager.prepare(jailJob('j_next'), project);

    const checkouts = await readdir(list);
    assert.deepEqual(checkouts.toSorted(), ['j_next', 'j_work']);
    const files = await readdir(kept);
    assert.deepEqual(files.toSorted(), ['file', 'gitdir']);
  });

  it(`does not let the janitor delete what an entry of ${kind} names`, async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const project = await projectOf(h, kind);
    const work = await h.manager.prepare(jailJob('j_work'), project);
    const common = String(work.commonDir);
    const list = listOf(common);
    const kept = await makeKept(common);
    // Git knows a checkout by the end of its path, and deletes that folder.
    const named = join(common, 'objects', work.root);
    await mkdir(dirname(named), { recursive: true });
    await symlink(kept, named);
    await writeFile(join(list, 'j_work/gitdir'), `${named}/.git\n`);
    await writeFile(join(kept, '.git'), `gitdir: ${join(list, 'j_work')}\n`);
    const folders = kind === 'a clone' ? [] : [project];
    const report = await clean(t, h, folders);

    assert.ok(report.actions.some(one => one.path === work.root && one.done));
    const files = await readdir(kept);
    assert.deepEqual(files.toSorted(), ['.git', 'file', 'gitdir']);
    // What it names is there.
    const checkouts = await readdir(list);
    assert.ok(checkouts.includes(basename(work.root)));
  });
}

/**
 * Runs something in the place of `stat` for one path.
 *
 * @param {TestContext} t - Puts it back after the test
 * @param {string} at - The path
 * @param {() => Promise<never>} answer - What happens then
 */
const answerFor = (t, at, answer) => {
  const { stat } = fs;
  t.mock.method(
    fs,
    'stat',
    (/** @type {string} */ path, /** @type {any} */ options) =>
      path === at ? answer() : stat(path, options)
  );
  syncBuiltinESMExports();
  restoreBuiltinsAfter(t);
};

for (const code of ['EACCES', 'EIO', 'EMFILE', 'ESTALE']) {
  it(`keeps the entry of a checkout when its disk says ${code}`, async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const { root, commonDir } = await h.prepare('j_work');
    answerFor(t, join(root, '.git'), async () => {
      throw Object.assign(new Error(code), { code });
    });
    await h.prepare('j_next');
    const checkouts = await readdir(listOf(String(commonDir)));
    assert.deepEqual(checkouts.toSorted(), ['j_next', 'j_work']);
  });
}

it('finds a checkout by a path that counts from its entry', async t => {
  const h = await jailHome(t);
  if (!h) {
    return;
  }
  const { root, commonDir } = await h.prepare('j_work');
  const list = listOf(String(commonDir));
  const entry = await realpath(join(list, 'j_work'));
  const checkout = await realpath(root);
  // As `git worktree add --relative-paths` writes it.
  const path = relative(entry, join(checkout, '.git'));
  await writeFile(join(entry, 'gitdir'), `${path}\n`);
  await mkdir(join(list, 'old'));
  await writeFile(join(list, 'old/gitdir'), '../../../../gone/.git\n');
  await h.prepare('j_next');
  const checkouts = await readdir(list);
  assert.deepEqual(checkouts.toSorted(), ['j_next', 'j_work']);
});

it('deletes the entry that it looked at, whatever takes its name', async t => {
  const h = await jailHome(t);
  if (!h) {
    return;
  }
  const { commonDir } = await h.prepare('j_work');
  const list = listOf(String(commonDir));
  const old = join(list, 'old');
  const work = join(list, 'j_work');
  await mkdir(old);
  await writeFile(join(old, 'gitdir'), '/gone/checkout/.git\n');
  const before = await readdir(work);
  let exchanged = false;
  answerFor(t, '/gone/checkout/.git', async () => {
    if (!exchanged) {
      exchanged = true;
      await rename(old, join(list, 'aside'));
      await rename(work, old);
      await rename(join(list, 'aside'), work);
    }
    throw Object.assign(new Error('gone'), { code: 'ENOENT' });
  });
  await h.prepare('j_next');
  assert.ok(exchanged);
  const after = await readdir(old);
  assert.deepEqual(after, before);
});

it('shows the maintenance no checkouts, whatever a job puts there', async t => {
  const h = await jailHome(t);
  if (!h) {
    return;
  }
  const { commonDir } = await h.prepare('j_work');
  const common = String(commonDir);
  const kept = await makeKept(common);
  await symlink('../modules/kept', join(listOf(common), 'j_link'));
  const loose = await makeWork(h.paths.repo('demo'));
  const env = { ...h.deps.env, GIT_DIR: common, GIT_COMMON_DIR: common };
  const command = ['-c', 'gc.autoDetach=false', 'maintenance', 'run', '--auto'];
  await runGit(command, { cwd: common, env });
  await packed(loose);
  const files = await readdir(kept);
  assert.deepEqual(files.toSorted(), ['file', 'gitdir']);
  const checkouts = await readdir(listOf(common));
  assert.deepEqual(checkouts.toSorted(), ['j_link', 'j_work']);
});

it('keeps the objects that only a checkout uses', async t => {
  const h = await jailHome(t);
  if (!h) {
    return;
  }
  const work = await h.prepare('j_work');
  const repo = h.paths.repo('demo');
  await writeFile(join(work.root, 'staged'), 'staged long ago\n');
  git(work.root, ['add', 'staged']);
  const id = git(work.root, ['rev-parse', ':staged']);
  const object = join(repo, '.git/objects', id.slice(0, 2), id.slice(2));
  const loose = await makeWork(repo);
  const old = new Date(Date.now() - 90 * 24 * 3_600_000);
  for (const file of [object, ...loose]) {
    await utimes(file, old, old);
  }

  await h.prepare('j_next');
  await packed(loose);
  const { stdout } = await runGit(['cat-file', 'blob', id], {
    cwd: work.root,
    env: pinnedEnv(work, h.deps.env),
  });
  assert.equal(stdout, 'staged long ago\n');
});

it('says what is in the way of a new entry, and leaves it', async t => {
  const common = await mkdtemp(join(tmpdir(), 'vsp-entry-'));
  t.after(() => rm(common, { recursive: true, force: true }));
  const place = join(listOf(common), 'j_new');
  const entry = join(common, 'closed/j_new');
  for (const [dir, text] of [
    [place, 'of a job\n'],
    [entry, 'new\n'],
  ]) {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'HEAD'), text);
  }
  await assert.rejects(
    moveEntry(common, entry),
    /worktrees\/j_new is in the way of a new checkout.*retry the job$/
  );
  const text = await readFile(join(place, 'HEAD'), 'utf8');
  assert.equal(text, 'of a job\n');
});

it('says so if no new entry can be moved into the list', async t => {
  const common = await mkdtemp(join(tmpdir(), 'vsp-entry-'));
  t.after(() => rm(common, { recursive: true, force: true }));
  await mkdir(listOf(common));
  // As for a list that is a mount of its own.
  t.mock.method(fs, 'rename', async () => {
    throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' });
  });
  syncBuiltinESMExports();
  restoreBuiltinsAfter(t);
  await assert.rejects(
    moveEntry(common, join(common, 'new-j_new/j_new')),
    /worktrees is a mount of its own.*unmount it/
  );
});
