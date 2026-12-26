import assert from 'node:assert/strict';
import { appendFile, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { describe, it } from 'node:test';

import { jailHome } from '#executor/__tests__/fixtures/jail-home.mjs';
import { runGit } from '#executor/git.mjs';
import { pinnedEnv } from '#executor/workspace-context.mjs';
import { git } from '#test/executor.mjs';

import { useJail } from '../index.mjs';
import { fileSettings } from '../settings.mjs';

/** @import { TestContext } from 'node:test' */

/**
 * A folder beside the home, for things of the owner.
 *
 * @param {TestContext} t - Cleanup
 * @param {{ home: string }} h - Workspaces
 * @returns {Promise<string>}
 */
const besideHome = async (t, { home }) => {
  const dir = `${home}-owner`;
  await mkdir(dir, { mode: 0o755 });
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

describe('a repository of the owner in the jail', () => {
  it('can be reached through a link', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const dir = await besideHome(t, h);
    const checkout = join(dir, 'checkout');
    git(h.root, ['worktree', 'add', '--quiet', checkout]);
    const name = join(dir, 'link');
    await symlink(h.root, name);
    await writeFile(
      join(checkout, '.git'),
      `gitdir: ${name}/.git/worktrees/checkout\n`
    );
    const { code, stdout, stderr } = await runGit(['rev-parse', 'HEAD'], {
      cwd: checkout,
      env: h.deps.env,
    });
    assert.equal(code, 0, stderr);
    assert.equal(stdout.trim(), git(h.root, ['rev-parse', 'HEAD']));
  });

  it('can have its checkout in another place', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const dir = await besideHome(t, h);
    const config = join(h.root, '.git/config');
    // As in a submodule.
    const place = relative(join(h.root, '.git'), dir);
    git(h.root, ['config', 'core.worktree', place]);
    const { code, stdout, stderr } = await runGit(
      ['config', '-f', config, '--get', 'core.worktree'],
      { env: h.deps.env }
    );
    assert.equal(code, 0, stderr);
    assert.equal(stdout, `${place}\n`);
  });

  it('can have its own list of ignored files in the Git folder', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const list = join(h.root, '.git/more-ignore');
    await writeFile(list, '*.private\n');
    git(h.root, ['config', 'core.excludesFile', list]);
    const { stdout } = await runGit(
      ['check-ignore', '--no-index', 'login.private'],
      { cwd: h.root, env: h.deps.env }
    );
    assert.equal(stdout, 'login.private\n');
  });

  it('may name files of the owner, unlike the settings of the user', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const dir = await besideHome(t, h);
    const list = join(dir, 'ignore');
    await writeFile(list, '*.private\n');
    const { home } = h;
    const common = join(h.root, '.git');
    const copies = join(home, 'git');
    const { env } = h.deps;
    git(h.root, ['config', 'core.excludesFile', list]);
    const settings = join(home, '.gitconfig');
    await writeFile(settings, '[core]\n\tattributesFile = /dev/null\n');

    // As if the repository, and the file, belonged to somebody else.
    const { getuid } = process;
    const me = Number(getuid?.());
    t.after(() => {
      process.getuid = getuid;
    });
    process.getuid = () => me + 1;
    const theirs = await fileSettings(env, copies, { common });
    assert.equal(theirs.read.length, 1);

    git(h.root, ['config', '--unset', 'core.excludesFile']);
    await appendFile(settings, `\texcludesFile = ${list}\n`);
    await assert.rejects(
      fileSettings(env, copies, { common }),
      /on the way of core\.excludesfile, belongs to another user/
    );
  });
});

it('shows the attributes of the system to Git', async t => {
  const h = await jailHome(t);
  if (!h) {
    return;
  }
  const mine = await h.prepare('j_mine');
  const attributes = join(h.home, 'system-attributes');
  await writeFile(attributes, '*.txt made-up=yes\n');
  // Most systems have no such file, so another one stands in for it.
  const bwrap = join(h.home, 'bwrap');
  await writeFile(
    bwrap,
    `#!/bin/bash
args=("$@")
for i in "\${!args[@]}"; do
  if [ "\${args[i]}" = --ro-bind-try ] && [ "\${args[i + 1]}" = /etc/gitattributes ]; then
    args[i + 1]='${attributes}'
  fi
done
exec bwrap "\${args[@]}"
`,
    { mode: 0o700 }
  );
  useJail(h.paths, bwrap);
  const { stdout } = await runGit(['check-attr', 'made-up', 'a.txt'], {
    cwd: mine.root,
    env: pinnedEnv(mine, h.deps.env),
  });
  assert.equal(stdout, 'a.txt: made-up: yes\n');
});
