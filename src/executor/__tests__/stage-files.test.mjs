import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, lstat, mkdir, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { shellQuote } from '#core/shell.mjs';
import { git } from '#test/executor.mjs';

import { commitAll, nested, setup } from './fixtures/checkout.mjs';

it('stages the same as git add', async t => {
  const { dir, at, put, compare } = await setup(t);
  for (const name of [
    'edited',
    'deleted',
    'mode',
    'file-to-folder',
    'folder-to-file/a',
    'folder-to-link/a',
    'file-to-link',
    'file-to-repository',
    'kept.log',
    '-dash',
    '*glob',
    'line\nbreak',
    // Latin-1, which is not UTF-8.
    'edited-\xe9',
    'deleted-\xe9',
    'to-link-\xe9',
  ]) {
    await put(name);
  }
  for (const name of ['same', 'moved', 'removed', 'emptied']) {
    await nested(join(dir, name));
  }
  commitAll(dir, 'before');

  await put('.gitignore', '*.log\n');
  for (const name of [
    'edited',
    'kept.log',
    '-dash',
    '*glob',
    'line\nbreak',
    'edited-\xe9',
  ]) {
    // Of another size: Git compares times by the second.
    await put(name, 'a longer new text\n');
  }
  await chmod(join(dir, 'mode'), 0o755);
  for (const name of [
    'deleted',
    'file-to-folder',
    'folder-to-file',
    'folder-to-link',
    'file-to-link',
    'file-to-repository',
    'removed',
    'emptied',
    'deleted-\xe9',
    'to-link-\xe9',
  ]) {
    await rm(at(name), { recursive: true });
  }
  await put('file-to-folder/a');
  await put('folder-to-file');
  await symlink('same', join(dir, 'folder-to-link'));
  await symlink('edited', join(dir, 'file-to-link'));
  await symlink('edited', at('to-link-\xe9'));
  await nested(join(dir, 'file-to-repository'));
  await mkdir(join(dir, 'emptied'));
  await nested(join(dir, 'added/repository'));
  await put('added/file');
  await put('added-\xe9');
  await put('ignored.log');
  await put('same/file', 'edit in a submodule\n');
  git(join(dir, 'moved'), ['commit', '-q', '--allow-empty', '-m', 'moved']);

  const { staged, expected } = await compare();
  assert.equal(staged, expected);
  assert.match(staged, /^160000 .*\tadded\/repository$/m);
  assert.match(staged, /\t"added-\\351"$/m);
});

it('leaves submodules the project ignores where they are', async t => {
  const { dir, put, compare } = await setup(t);
  for (const name of ['ignored', 'followed']) {
    await nested(join(dir, name));
    git(dir, ['config', '-f', '.gitmodules', `submodule.${name}.path`, name]);
  }
  git(dir, ['config', '-f', '.gitmodules', 'submodule.ignored.ignore', 'all']);
  // What is left in there of a submodule that became a file.
  git(dir, ['config', '-f', '.gitmodules', 'submodule.old.path', 'README.md']);
  git(dir, ['config', '-f', '.gitmodules', 'submodule.old.ignore', 'all']);
  commitAll(dir, 'before');
  for (const name of ['ignored', 'followed']) {
    git(join(dir, name), ['commit', '-q', '--allow-empty', '-m', 'moved']);
  }
  await put('README.md');
  // `git add` does not read this one.
  git(dir, ['config', 'submodule.followed.ignore', 'all']);
  // Only since Git 2.54 does `git add` leave out a submodule like that.
  const { staged, expected } = await compare();
  assert.equal(staged, expected);
  const moved = git(join(dir, 'followed'), ['rev-parse', 'HEAD']);
  assert.ok(staged.includes(`160000 ${moved} 0\tfollowed`));
  const file = git(dir, ['hash-object', 'README.md']);
  assert.ok(staged.includes(`${file} 0\tREADME.md`));
});

for (const name of ['git~1', '.gitmodules']) {
  it(`fails on a name Git refuses instead of leaving the file out (${name})`, async t => {
    const { dir, put, stage } = await setup(t);
    await put('.gitmodules', '');
    commitAll(dir, 'before');
    await put('other');
    await rm(join(dir, name), { force: true });
    await symlink('other', join(dir, name));
    await assert.rejects(stage(), error => {
      assert.ok(
        String(error).includes(`Git refuses to save ${shellQuote(name)},`)
      );
      assert.match(
        String(error),
        /While no job runs, the owner must change or remove it\./
      );
      return true;
    });
    const left = await lstat(join(dir, name));
    assert.ok(left.isSymbolicLink());
  });
}

it('keeps the mode of a file in conflict that has none on disk', async t => {
  const { dir, put, compare } = await setup(t);
  await put('README.md', 'one\r\n');
  const id = git(dir, ['hash-object', '-w', 'README.md']);
  git(dir, ['config', 'core.fileMode', 'false']);
  git(dir, ['config', 'core.autocrlf', 'input']);
  git(dir, ['update-index', '--force-remove', 'README.md']);
  // Our side deleted it, so the first of the others counts.
  const input = [1, 3].map(n => `100755 ${id} ${n}\tREADME.md\n`).join('');
  execFileSync('git', ['update-index', '--index-info'], { cwd: dir, input });
  const { staged, expected } = await compare();
  assert.equal(staged, expected);
  assert.match(staged, /^100755 .* 0\tREADME\.md$/m);
});

it('still knows an ignored file that became a link after a failed try', async t => {
  const { dir, put, stage } = await setup(t);
  await put('kept.log');
  commitAll(dir, 'before');
  await put('.gitignore', '*.log\n');
  await rm(join(dir, 'kept.log'));
  await symlink('README.md', join(dir, 'kept.log'));
  await put('unfit');
  await put('.git/info/attributes', 'unfit filter=broken\n');
  git(dir, ['config', 'filter.broken.clean', 'false']);
  git(dir, ['config', 'filter.broken.required', 'true']);
  await assert.rejects(stage());
  git(dir, ['config', 'filter.broken.clean', 'cat']);
  await stage();
  assert.match(git(dir, ['ls-files', '-s', 'kept.log']), /^120000 /);
});

it('fails on a repository without a commit in place of a file', async t => {
  const { dir, put, stage } = await setup(t);
  await put('work');
  commitAll(dir, 'before');
  await rm(join(dir, 'work'));
  await mkdir(join(dir, 'work'));
  git(join(dir, 'work'), ['init', '-q']);
  await put('work/new');
  await assert.rejects(stage(), /Git refuses to save work,/);
});
