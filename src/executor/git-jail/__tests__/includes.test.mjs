/** @import { CommandResult } from '#core/types.d.ts' */

import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { jailHome, jailJob } from '#executor/__tests__/fixtures/jail-home.mjs';
import { runGit } from '#executor/git.mjs';
import { pinnedEnv } from '#executor/workspace-context.mjs';
import { git } from '#test/executor.mjs';

/** @import { Workspace } from '#executor/types.d.ts' */

/** @typedef {NonNullable<Awaited<ReturnType<typeof jailHome>>>} Home */

/**
 * Writes the user's Git config.
 *
 * @param {Home} h - Workspaces
 * @param {string} condition - When the second file counts
 */
const include = async (h, condition) => {
  await writeFile(
    join(h.home, '.gitconfig'),
    `[includeIf "${condition}"]\n\tpath = work.gitconfig\n`
  );
  await writeFile(
    join(h.home, 'work.gitconfig'),
    '[core]\n\texcludesFile = ~/work-ignore\n'
  );
  await writeFile(join(h.home, 'work-ignore'), '*.private\n');
};

/**
 * Whether Git takes a file from a checkout that only the user's settings leave
 * out.
 *
 * @param {Home} h - Workspaces
 * @param {Workspace} work - The checkout
 * @returns {Promise<boolean>}
 */
const takes = async (h, work) => {
  await writeFile(join(work.root, 'login.private'), 'made-up\n');
  const { stdout, stderr } = await runGit(['status', '--short'], {
    cwd: work.root,
    env: pinnedEnv(work, h.deps.env),
  });
  assert.equal(stderr, '');
  return stdout.includes('login.private');
};

describe('what the user includes with includeIf', () => {
  it('counts for a remote', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    await include(h, `hasconfig:remote.*.url:${h.root}`);
    const work = await h.prepare('j_work');
    const found = await takes(h, work);
    assert.equal(found, false);
  });

  it('counts for a branch, not without one', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    await include(h, 'onbranch:vespiary/**');
    const work = await h.prepare('j_work');
    assert.match(work.branch ?? '', /^vespiary\//);
    const found = await takes(h, work);
    assert.equal(found, false);
    const other = await h.prepare('j_other');
    git(other.root, ['checkout', '--quiet', '--detach']);
    const detached = await takes(h, other);
    assert.equal(detached, true);
  });

  it('counts for the place of a folder project, not of others', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    await include(h, `gitdir:${h.root}/`);
    const project = /** @type {typeof h.project} */ ({
      ...h.project,
      id: 'p_folder',
      name: 'folder',
      sourceKind: 'path',
    });
    const work = await h.manager.prepare(jailJob('j_folder'), project);
    const found = await takes(h, work);
    assert.equal(found, false);

    const clone = await h.prepare('j_clone');
    const elsewhere = await takes(h, clone);
    assert.equal(elsewhere, true);
  });

  it('leaves the address of a remote as clone, fetch and push see it', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const before = await h.prepare('j_before');
    assert.ok(before.repositoryIdentity);
    await include(h, `hasconfig:remote.*.url:${h.root}`);
    await writeFile(
      join(h.home, 'work.gitconfig'),
      `[url "/elsewhere/"]\n\tinsteadOf = ${h.root}\n`
    );
    const work = await h.prepare('j_work');
    assert.equal(work.repositoryIdentity, before.repositoryIdentity);
    const { stdout } = await runGit(['remote', 'get-url', 'origin'], {
      cwd: before.root,
      env: pinnedEnv(before, h.deps.env),
    });
    assert.equal(stdout.trim(), h.root);
  });

  it('makes no unsigned commit where it turns signing on', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    await include(h, `hasconfig:remote.*.url:${h.root}`);
    await writeFile(
      join(h.home, 'work.gitconfig'),
      '[commit]\n\tgpgSign = true\n[gpg]\n\tformat = ssh\n[user]\n\tsigningKey = ~/.ssh/id_ed25519\n'
    );
    const work = await h.prepare('j_work');
    const options = { cwd: work.root, env: pinnedEnv(work, h.deps.env) };
    const { code, stderr } = await runGit(
      [
        '-c',
        'user.name=Demo',
        '-c',
        'user.email=demo@example.invalid',
        'commit',
        '--allow-empty',
        '--message=work',
      ],
      options
    );
    assert.notEqual(code, 0);
    assert.match(stderr, /failed to write commit object/);
    const head = git(work.root, ['rev-parse', 'HEAD']);
    assert.equal(head, work.baseCommit);
  });

  it('does not depend on files of a job', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    await include(h, `hasconfig:remote.*.url:${h.root}`);
    const work = await h.prepare('j_work');
    const gitDir = String(work.gitDir);
    const planted = join(h.root, '..', `${h.home.split('/').at(-1)}-planted`);
    await mkdir(join(planted, 'objects'), { recursive: true });
    await mkdir(join(planted, 'refs'));
    t.after(() => rm(planted, { recursive: true, force: true }));
    await writeFile(
      join(planted, 'config'),
      '[core]\n\trepositoryformatversion = 9\n[remote "origin"]\n\turl = /elsewhere\n'
    );
    await writeFile(join(gitDir, 'commondir'), `${planted}\n`);
    await writeFile(join(gitDir, 'config'), '[remote]\n\tbroken');
    const found = await takes(h, work);
    assert.equal(found, false);
  });

  it('stops a command when Git cannot read it', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const work = await h.prepare('j_work');
    await include(h, 'onbranch:vespiary/**');
    const included = join(h.home, 'work.gitconfig');
    await writeFile(included, '[core');
    await assert.rejects(
      takes(h, work),
      /includes with includeIf: .*bad config line \d in file .*work\.gitconfig/s
    );
    await writeFile(join(h.home, '.gitconfig'), '[core');
    await assert.rejects(
      takes(h, work),
      /Git config of the daemon's user: .*bad config line \d in file .*\.gitconfig/s
    );
  });
});

/**
 * @param {Home} h - Workspaces
 * @param {string} filter - Its settings
 */
const useFilter = async (h, filter) => {
  await writeFile(join(h.home, '.gitconfig'), `[filter "loud"]\n${filter}\n`);
  await writeFile(join(h.root, '.gitattributes'), '*.loud filter=loud\n');
  await writeFile(join(h.root, 'first.loud'), 'FIRST\n');
  git(h.root, ['add', '-A']);
  git(h.root, ['commit', '--quiet', '-m', 'Use a filter']);
};

/**
 * Stages a file that the filter is for.
 *
 * @param {Home} h - Workspaces
 * @param {Workspace} work - The checkout
 * @returns {Promise<CommandResult>}
 */
const stage = async (h, work) => {
  await writeFile(join(work.root, 'new.loud'), 'new\n');
  return runGit(['add', 'new.loud'], {
    cwd: work.root,
    env: pinnedEnv(work, h.deps.env),
  });
};

describe('the filters of the user', () => {
  it('work in the jail', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    await useFilter(h, '\tclean = tr a-z A-Z\n\tsmudge = tr A-Z a-z');
    const work = await h.prepare('j_work');
    const { code } = await stage(h, work);
    assert.equal(code, 0);
    assert.equal(git(work.root, ['show', ':new.loud']), 'NEW');
    const text = await readFile(join(work.root, 'first.loud'), 'utf8');
    assert.equal(text, 'first\n');
  });

  it('can have one half only', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    await useFilter(h, '\tclean = tr a-z A-Z');
    const work = await h.prepare('j_work');
    const { code } = await stage(h, work);
    assert.equal(code, 0);
    assert.equal(git(work.root, ['show', ':new.loud']), 'NEW');
  });

  it('may fail where the user says so', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    await useFilter(h, `\tclean = ${h.home}/bin/loud\n\trequired = false`);
    const work = await h.prepare('j_work');
    const { code } = await stage(h, work);
    assert.equal(code, 0);
    assert.equal(git(work.root, ['show', ':new.loud']), 'new');
  });

  it('stop a command when their program is not there', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    await useFilter(h, `\tclean = ${h.home}/bin/loud`);
    const work = await h.prepare('j_work');
    const { code, stderr } = await stage(h, work);
    assert.equal(code, 128);
    assert.match(stderr, /new\.loud: clean filter 'loud' failed/);
    assert.match(stderr, /only programs in \/usr/);
  });
});
