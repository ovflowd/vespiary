/** @import { WorkspaceContext } from '../workspace-types.d.ts' */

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
import { dirname, join } from 'node:path';
import { it } from 'node:test';
import { pathToFileURL } from 'node:url';

import { createLogger } from '#core/logger.mjs';
import { createPaths } from '#core/paths.mjs';
import {
  cleanupExecutors,
  createExecutorHarness,
  createSourceRepo,
  git,
  reviewOptions,
  waitForState,
} from '#test/executor.mjs';
import { sandboxProblem, useTestJail } from '#test/git-jail.mjs';
import { tempDirectory } from '#test/temp.mjs';

import { behindBase, integrateBase } from '../base-freshness.mjs';
import { resolveBase } from '../branches.mjs';
import { syncClone } from '../clone.mjs';
import { dropJail } from '../git-jail/index.mjs';
import { gitEnv } from '../git.mjs';
import { createWorkspaceContext } from '../workspace-context.mjs';
import { addWorktree } from '../worktree.mjs';
import { restoreBuiltinsAfter } from './fixtures/builtin-mocks.mjs';

/** @import { TestContext } from 'node:test' */
/** @import { Job, Project } from '#services/types.d.ts' */
/** @import { Workspace } from '../types.d.ts' */

const ORIGIN = 'refs/remotes/origin';
const MAIN = `${ORIGIN}/main`;
const HEAD = `${ORIGIN}/HEAD`;
const version = Number(git('.', ['--version']).split('.')[1]);
const noLinks = process.platform === 'win32' && 'links need privileges';

/**
 * A host with some branches, and its shared clone. The clone's branch `mine` is
 * the first commit of a job, `work` on the host the whole work.
 *
 * @param {TestContext} t - Test
 * @param {'files' | 'reftable'} [format] - How the clone keeps its refs
 * @param {boolean} [isolated] - Whether jobs have a user of their own
 * @returns {Promise<{ context: WorkspaceContext; host: string; repo: string; dir: string; fetch: (env?: Record<string, string>) => Promise<string>; elsewhere: string; advance(): string; tracked: () => string[]; hosted: () => string[]; checkout(fields: Partial<Job>): Promise<{ job: Job; workspace: Workspace; }>; }>}
 */
async function cloned(t, format = 'files', isolated = false) {
  const host = await createSourceRepo();
  t.after(() => rm(host, { recursive: true }));
  for (const branch of ['gone', 'topic/one']) {
    git(host, ['branch', branch]);
  }
  git(host, ['checkout', '-q', '-b', 'work']);
  for (const file of ['first.js', 'second.js']) {
    await writeFile(join(host, file), 'work\n');
    git(host, ['add', '-A']);
    git(host, ['commit', '-qm', file]);
  }
  git(host, ['checkout', '-q', 'main']);
  const home = await tempDirectory('vespiary-refs-');
  t.after(() => home[Symbol.asyncDispose]());
  const paths = createPaths(home.path);
  if (isolated) {
    await useTestJail(paths);
    t.after(() => dropJail(paths));
  }
  const context = createWorkspaceContext({
    paths,
    isolated,
    env: {
      ...gitEnv({
        PATH: process.env.PATH,
        HOME: home.path,
        GIT_CONFIG_NOSYSTEM: '1',
      }),
      GIT_DEFAULT_REF_FORMAT: format,
    },
    log: createLogger({ level: 'silent' }),
  });
  const project = /** @type {Project} */ ({
    name: 'site',
    source: pathToFileURL(host).href,
  });
  /**
   * @param {Record<string, string>} [env] - Added to Git's
   * @returns {Promise<string>}
   */
  const fetch = env => syncClone(context, project, env);
  const repo = await fetch();
  const dir = join(repo, '.git');
  git(repo, ['update-ref', 'refs/heads/mine', `${ORIGIN}/work~1`]);

  return {
    context,
    host,
    repo,
    dir,
    fetch,
    elsewhere: join(home.path, 'elsewhere'),

    /**
     * The host moves on.
     * @returns {string}
     */
    advance() {
      git(host, ['commit', '-q', '--allow-empty', '-m', 'news']);
      return git(host, ['rev-parse', 'main']);
    },

    /**
     * What the clone has of the host.
     * @returns {string[]}
     */
    tracked: () =>
      git(repo, [
        'for-each-ref',
        '--format=%(refname:lstrip=3) %(objectname) %(symref)',
        `${ORIGIN}/`,
      ])
        .split('\n')
        .map(line => line.trimEnd()),

    /**
     * What it should have.
     * @returns {string[]}
     */
    hosted: () => [
      `HEAD ${git(host, ['rev-parse', 'HEAD'])} ${MAIN}`,
      ...git(host, [
        'for-each-ref',
        '--format=%(refname:lstrip=2) %(objectname)',
        'refs/heads/',
      ]).split('\n'),
    ],

    /** @param {Partial<Job>} fields - The job
     * @returns {Promise<{ job: Job, workspace: Workspace }>} Its checkout */
    async checkout(fields) {
      const job = /** @type {Job} */ ({
        branch: null,
        baseRef: 'main',
        metadata: {},
        ...fields,
      });
      const root = paths.worktree('site', job.id);
      const place = { repoDir: repo, commonDir: dir, remote: true };
      const added = await addWorktree(context, {
        job,
        worktree: root,
        ...place,
      });
      const workspace = { cwd: root, root, isGit: true, ...place, ...added };
      return { job, workspace };
    },
  };
}

/** @typedef {Awaited<ReturnType<typeof cloned>>} Clone */

/**
 * What a job can leave in the clone with Git.
 *
 * @type {Record<string, (clone: Clone) => unknown>}
 */
const left = {
  'another commit': ({ repo }) =>
    git(repo, ['update-ref', MAIN, 'refs/heads/mine']),
  'a link to a branch of its own': ({ repo }) =>
    git(repo, ['symbolic-ref', MAIN, 'refs/heads/mine']),
  'a link that names the right commit for now': ({ repo }) => {
    git(repo, ['update-ref', 'refs/heads/same', MAIN]);
    git(repo, ['symbolic-ref', MAIN, 'refs/heads/same']);
  },
  'a link that leads nowhere': ({ repo }) =>
    git(repo, ['symbolic-ref', MAIN, 'refs/heads/nowhere']),
  'a link in a circle': ({ repo }) => git(repo, ['symbolic-ref', MAIN, HEAD]),
  'nothing at all': ({ repo }) => git(repo, ['update-ref', '-d', MAIN]),
  'a branch the host does not have': ({ repo }) =>
    git(repo, ['update-ref', `${ORIGIN}/more`, 'refs/heads/mine']),
  'a link to a branch the host has deleted': ({ repo, host }) => {
    git(repo, ['symbolic-ref', `${ORIGIN}/more`, `${ORIGIN}/gone`]);
    git(host, ['branch', '-qD', 'gone']);
  },
  'another default branch': ({ repo }) =>
    git(repo, ['symbolic-ref', HEAD, `${ORIGIN}/work`]),
  'a commit for the default branch': ({ repo }) =>
    git(repo, ['update-ref', '--no-deref', HEAD, 'refs/heads/mine']),
  'no default branch': ({ repo }) =>
    git(repo, ['symbolic-ref', '--delete', HEAD]),
};

/**
 * The same in the files Git keeps refs in.
 *
 * @type {typeof left}
 */
const leftInFiles = {
  'a link out of the refs': ({ dir }) =>
    writeFile(join(dir, MAIN), 'ref: ../../config\n'),
  'a link to the refs of a checkout': ({ dir }) =>
    writeFile(join(dir, MAIN), 'ref: worktrees/j_one/HEAD\n'),
  'a link that leads nowhere, for a branch the host does not have': ({ dir }) =>
    writeFile(join(dir, ORIGIN, 'more'), 'ref: refs/heads/nowhere\n'),
  'another entry among the packed ones': async ({ repo, dir }) => {
    git(repo, ['pack-refs', '--all']);
    const file = join(dir, 'packed-refs');
    const packed = await readFile(file, 'utf8');
    const mine = git(repo, ['rev-parse', 'refs/heads/mine']);
    const changed = packed
      .split('\n')
      .map(line => (line.endsWith(` ${MAIN}`) ? `${mine} ${MAIN}` : line));
    assert.notEqual(changed.join('\n'), packed);
    await writeFile(file, changed.join('\n'));
  },
  'an empty folder': async ({ dir }) => {
    await rm(join(dir, MAIN), { force: true });
    await mkdir(join(dir, MAIN));
  },
  'a folder with a branch in it': async ({ repo, dir }) => {
    const mine = git(repo, ['rev-parse', 'refs/heads/mine']);
    git(repo, ['update-ref', '-d', MAIN]);
    await mkdir(join(dir, MAIN), { recursive: true });
    await writeFile(join(dir, MAIN, 'more'), `${mine}\n`);
  },
};

for (const format of /** @type {const} */ (['files', 'reftable'])) {
  for (const [name, leave] of Object.entries({
    ...left,
    ...(format === 'files' && leftInFiles),
  })) {
    it(
      `gives the clone what the host has, whatever a job left: ${name} (${format})`,
      { skip: format === 'reftable' && version < 45 && 'Git before 2.45' },
      async t => {
        const clone = await cloned(t, format);
        const { context, repo, dir, advance, fetch, tracked, hosted } = clone;
        await leave(clone);
        const own = git(repo, ['for-each-ref', 'refs/heads/']);
        const main = advance();
        await fetch();
        assert.deepEqual(tracked(), hosted());
        const { baseCommit } = await resolveBase(context, repo, {
          baseRef: 'main',
          remote: true,
        });
        assert.equal(baseCommit, main);
        // Nothing went to what a link led to.
        assert.equal(git(repo, ['for-each-ref', 'refs/heads/']), own);
        if (format === 'files') {
          const names = await readdir(join(dir, ORIGIN));
          assert.equal(names.includes('more'), false);
        }
      }
    );
  }
}

it('works with what the host said, also when a job changes the clone after the fetch', async t => {
  const { context, repo, host, advance, fetch, checkout } = await cloned(t);
  const old = git(host, ['rev-parse', 'main']);
  const running = await checkout({ id: 'j_running', mode: 'rw' });
  const reviews = [];
  for (const reviewBaseRef of ['main', null]) {
    const review = await checkout({
      id: `j_${reviewBaseRef}`,
      kind: 'review',
      mode: 'ro',
      metadata: {
        reviewCommit: git(host, ['rev-parse', 'work']),
        reviewBase: old,
        reviewBaseRef,
      },
    });
    reviews.push(review);
  }
  const change = () => {
    for (const ref of [MAIN, HEAD]) {
      git(repo, ['symbolic-ref', ref, 'refs/heads/mine']);
    }
    git(repo, ['update-ref', `${ORIGIN}/more`, 'refs/heads/mine']);
  };

  await fetch();
  change();
  for (const baseRef of ['main', null]) {
    const { baseCommit } = await resolveBase(context, repo, {
      baseRef,
      remote: true,
    });
    assert.equal(baseCommit, old);
  }
  await assert.rejects(
    resolveBase(context, repo, { baseRef: 'more', remote: true }),
    /base ref more not found/
  );
  for (const { job, workspace } of reviews) {
    const { reviewFiles, baseUpdate = '' } = await integrateBase(
      context,
      workspace,
      job
    );
    assert.deepEqual(reviewFiles, ['first.js', 'second.js']);
    assert.doesNotMatch(baseUpdate, /as the base of the diff/);
  }

  const news = advance();
  await fetch();
  change();
  const behind = await behindBase(context, running.workspace, running.job);
  assert.equal(behind, news);
  for (const { job, workspace } of reviews) {
    const { reviewFiles, baseUpdate = '' } = await integrateBase(
      context,
      workspace,
      job
    );
    assert.deepEqual(reviewFiles, ['first.js', 'second.js']);
    assert.match(baseUpdate, new RegExp(`has moved to ${news} since`));
    assert.doesNotMatch(baseUpdate, /as the base of the diff/);
  }
});

/** What to delete where a job left something that is no link. */
const FOLDERS =
  /left something in (\S+\/refs\/remotes\/origin) or (\S+\/logs\/refs\/remotes\/origin)\. While no job of this project runs, the owner must remove those folders .* the next fetch\. Then/;

/** Names that a branch can have, and a job choose. */
const COMMANDS = {
  'a command': "x';touch${IFS}ran;'y",
  'a line separator and a command': "x\u2028';touch${IFS}ran;'y",
};

/**
 * What the daemon cannot replace, or would write through.
 *
 * @type {Record<string, { leave: (clone: Clone) => Promise<unknown>, says: RegExp }>}
 */
const refused = {
  'a lock': {
    leave: ({ dir }) => writeFile(join(dir, `${MAIN}.lock`), ''),
    says: FOLDERS,
  },
  'a lock on the default branch': {
    leave: async ({ repo, dir }) => {
      git(repo, ['symbolic-ref', HEAD, 'refs/heads/mine']);
      await writeFile(join(dir, `${HEAD}.lock`), '');
    },
    says: FOLDERS,
  },
  'a lock on a new tag': {
    leave: async ({ host, dir }) => {
      git(host, ['tag', 'new']);
      await mkdir(join(dir, 'refs/tags'), { recursive: true });
      await writeFile(join(dir, 'refs/tags/new.lock'), '');
    },
    says: / File exists\. .* or (\S+\/refs\/tags)\. .* next fetch, but not the tags that only this clone has\./,
  },
  'a folder with other files': {
    leave: async ({ repo, dir }) => {
      git(repo, ['update-ref', '-d', MAIN]);
      await mkdir(join(dir, MAIN), { recursive: true });
      await writeFile(join(dir, MAIN, '.keep'), '');
    },
    says: FOLDERS,
  },
  ...Object.fromEntries(
    Object.entries(COMMANDS).map(([what, branch]) => [
      `a lock on a branch with ${what} in its name`,
      {
        /** @param {Clone} clone - The clone */
        leave: async ({ host, dir }) => {
          git(host, ['branch', branch]);
          const lock = join(dir, ORIGIN, `${branch}.lock`);
          await mkdir(dirname(lock), { recursive: true });
          await writeFile(lock, '');
        },
        says: FOLDERS,
      },
    ])
  ),
  'a lock on a branch, with a new tag on the host': {
    leave: async ({ host, dir }) => {
      git(host, ['tag', 'new']);
      await writeFile(join(dir, `${MAIN}.lock`), '');
    },
    says: FOLDERS,
  },
  'a file that is no ref': {
    leave: ({ dir }) => writeFile(join(dir, MAIN), 'something else\n'),
    says: FOLDERS,
  },
  'packed refs nobody may change': {
    leave: async ({ host, dir }) => {
      git(host, ['branch', '-qD', 'gone']);
      await writeFile(join(dir, 'packed-refs.lock'), '');
    },
    says: /(\S+\/\.git\/packed-refs\.lock) is in the way\. While no job of this project runs, the owner must remove it /,
  },
  'a lock on the branch of the clone itself': {
    leave: async ({ dir }) => {
      await writeFile(join(dir, 'HEAD'), `ref: ${MAIN}\n`);
      await writeFile(join(dir, 'HEAD.lock'), '');
    },
    says: /(\S+\/\.git\/HEAD\.lock) is in the way\. While no job of this project runs, the owner must remove it /,
  },
  'a link in place of the folder': {
    leave: async ({ dir, elsewhere }) => {
      const folder = join(dir, ORIGIN);
      await rename(folder, elsewhere);
      await symlink(elsewhere, folder);
    },
    says: /refs\/remotes\/origin is a link.*While no job runs, the owner must remove the link/s,
  },
  'a link in place of a folder in it': {
    leave: async ({ dir, elsewhere, host }) => {
      const folder = join(dir, ORIGIN, 'topic');
      await rm(folder, { recursive: true, force: true });
      await mkdir(elsewhere);
      await symlink(elsewhere, folder);
      git(host, ['branch', 'topic/two']);
    },
    says: FOLDERS,
  },
  'a folder in place of a log': {
    leave: async ({ dir }) => {
      const log = join(dir, 'logs', MAIN);
      await rm(log, { force: true });
      await mkdir(join(log, 'more'), { recursive: true });
      await writeFile(join(log, 'more', 'file'), '');
    },
    says: FOLDERS,
  },
  'a link in place of a log': {
    leave: async ({ dir, elsewhere }) => {
      const log = join(dir, 'logs', MAIN);
      await writeFile(elsewhere, 'keep\n');
      await mkdir(dirname(log), { recursive: true });
      await rm(log, { force: true });
      await symlink(elsewhere, log);
    },
    says: /logs\/refs\/remotes\/origin\/main is a link.*While no job runs, the owner must remove the link/s,
  },
};

/** @param {string} path - File or folder
 * @returns {Promise<unknown>} What is in it */
const contents = async path => {
  try {
    const names = await readdir(path, { recursive: true });
    return names.toSorted();
  } catch {
    return readFile(path, 'utf8').catch(() => null);
  }
};

for (const [name, { leave, says }] of Object.entries(refused)) {
  it(
    `stops where it cannot write what the host has: ${name}`,
    { skip: noLinks },
    async t => {
      const clone = await cloned(t);
      const { advance, fetch, elsewhere } = clone;
      await leave(clone);
      const before = await contents(elsewhere);
      advance();
      let said = '';
      try {
        await fetch();
      } catch (error) {
        said = String(error);
      }
      const [, ...paths] = says.exec(said) ?? [said, ''];
      assert.match(said, says);
      assert.ok(!said.includes('touch'), said);
      // Cut short, it must not tell anybody to delete the start of a path.
      assert.doesNotMatch(said, /delete.*\//is);
      const after = await contents(elsewhere);
      assert.deepEqual(after, before);
      if (paths.length) {
        // All that the message names is all that it takes.
        for (const path of paths) {
          await rm(path, { recursive: true });
        }
        await fetch();
      }
    }
  );
}

it('leaves a lock of a job to the user that jobs run as', async t => {
  const { host, dir, fetch } = await cloned(t);
  git(host, ['branch', '-qD', 'gone']);
  await writeFile(join(dir, 'packed-refs.lock'), '');
  t.mock.method(/** @type {any} */ (process), 'getuid', () => -1);
  await assert.rejects(
    fetch(),
    /packed-refs\.lock is in the way\. While no job of this project runs, the owner must remove it /
  );
});

for (const [name, path] of [
  ['the folder with the branches', ORIGIN],
  ['a folder above it', 'refs/remotes'],
  ['a folder in it', `${ORIGIN}/topic`],
]) {
  it(
    `lists nothing from behind a link in place of ${name}`,
    { skip: noLinks },
    async t => {
      const { dir, elsewhere, fetch } = await cloned(t);
      await mkdir(join(elsewhere, 'origin'), { recursive: true });
      await writeFile(join(elsewhere, 'behind'), '');
      await writeFile(join(elsewhere, 'origin/behind'), '');
      await rm(join(dir, path), { recursive: true, force: true });
      await symlink(elsewhere, join(dir, path));

      const { readdir: list } = fs;
      /** @type {string[]} */
      const listed = [];
      t.mock.method(fs, 'readdir', async (/** @type {any[]} */ ...args) => {
        const entries = await Reflect.apply(list, fs, args);
        for (const entry of entries) {
          listed.push(entry.name ?? entry);
        }
        return entries;
      });
      syncBuiltinESMExports();
      restoreBuiltinsAfter(t);
      await assert.rejects(fetch(), /refs\/remotes/);
      assert.equal(listed.includes('behind'), false);
    }
  );
}

it(
  'passes over folders that git cannot open',
  { skip: noLinks || (!process.getuid?.() && 'root opens every folder') },
  async t => {
    const { dir, elsewhere, fetch, advance, tracked, hosted } = await cloned(t);
    const name = 'd'.repeat(250);
    const half = Array(10).fill(name).join('/');
    const closed = join(dir, ORIGIN, 'closed');
    await mkdir(join(dir, ORIGIN, half), { recursive: true });
    await mkdir(join(elsewhere, half), { recursive: true });
    await mkdir(closed, { mode: 0o000 });
    // Together they are longer than a path can be, so nothing could delete them.
    const [from, to] = [join(elsewhere, name), join(dir, ORIGIN, half, name)];
    await rename(from, to);
    advance();
    try {
      await fetch();
    } finally {
      await rename(to, from);
      await chmod(closed, 0o700);
    }
    const found = tracked();
    assert.deepEqual(found, hosted());
  }
);

it('names nothing from behind a link where jobs have a user of their own', async t => {
  for (const path of [ORIGIN, `${ORIGIN}/topic`]) {
    const clone = await cloned(t, 'files', true);
    const { context, dir, elsewhere, fetch, advance } = clone;
    const missing = await sandboxProblem(context.paths);
    if (missing) {
      t.skip(missing);
      return;
    }
    await mkdir(elsewhere, { mode: 0o700 });
    await writeFile(join(elsewhere, 'behind'), '');
    await rm(join(dir, path), { recursive: true, force: true });
    await symlink(elsewhere, join(dir, path));
    advance();
    await assert.rejects(fetch(), error => {
      const { message } = /** @type {Error} */ (error);
      assert.match(message, /refs\/remotes\/origin/);
      assert.doesNotMatch(message, /behind/);
      return true;
    });
    const files = await contents(elsewhere);
    assert.deepEqual(files, ['behind']);
  }
});

it('asks for a default branch where the host names none', async t => {
  const { context, repo, host, fetch } = await cloned(t);
  git(host, ['symbolic-ref', 'HEAD', 'refs/heads/nothing']);
  await fetch();
  assert.match(git(repo, ['rev-parse', 'HEAD']), /^[0-9a-f]{40}$/);
  await assert.rejects(
    resolveBase(context, repo, { baseRef: null, remote: true }),
    /names no default branch. Set one for the project/
  );
});

it('keeps work at its recorded start, and reviews none, once the host has dropped the target', async t => {
  const { context, repo, host, fetch, checkout } = await cloned(t);
  const old = git(host, ['rev-parse', 'main']);
  const running = await checkout({ id: 'j_running', mode: 'rw' });
  git(host, ['symbolic-ref', 'HEAD', 'refs/heads/nothing']);
  git(host, ['branch', '-qD', 'main']);
  await fetch();
  git(repo, ['update-ref', 'refs/heads/main', 'refs/heads/mine']);

  const behind = await behindBase(context, running.workspace, running.job);
  assert.equal(behind, null);
  for (const [reviewBaseRef, message] of [
    [
      'main',
      /^the target branch is gone: the host has no branch or tag main\./,
    ],
    [null, /^the target branch is gone: the host names no default branch\./],
  ]) {
    const { job, workspace } = await checkout({
      id: `j_${reviewBaseRef}`,
      kind: 'review',
      mode: 'ro',
      metadata: {
        reviewCommit: git(host, ['rev-parse', 'work']),
        reviewBase: old,
        reviewBaseRef,
      },
    });
    await assert.rejects(integrateBase(context, workspace, job), {
      name: 'PermanentJobError',
      message,
    });
  }
});

it('continues a branch of the host without a change to the settings of the clone', async t => {
  const { repo, dir, host, fetch, checkout } = await cloned(t);
  const before = await readFile(join(dir, 'config'), 'utf8');
  await fetch();
  git(repo, ['update-ref', `${ORIGIN}/topic/one`, 'refs/heads/mine']);
  const { workspace } = await checkout({
    id: 'j_topic',
    mode: 'rw',
    branch: 'topic/one',
  });
  const head = git(workspace.root, ['rev-parse', 'HEAD']);
  assert.equal(head, git(host, ['rev-parse', 'topic/one']));
  const after = await readFile(join(dir, 'config'), 'utf8');
  assert.equal(after, before);
});

it('starts a new clone of a project from its own host', async t => {
  const { context, repo, host, advance, fetch } = await cloned(t);
  await rm(repo, { recursive: true });
  const main = advance();
  await fetch();
  for (const baseRef of ['main', null]) {
    const { baseCommit } = await resolveBase(context, repo, {
      baseRef,
      remote: true,
    });
    assert.equal(baseCommit, main);
  }
  assert.equal(main, git(host, ['rev-parse', 'HEAD']));
});

it('leaves an ordinary clone as Git does', async t => {
  const { host, repo, dir, fetch, tracked, hosted, advance } = await cloned(t);
  git(host, ['tag', 'v1']);
  await fetch();
  assert.equal(git(repo, ['tag']), 'v1');
  const files = async () => {
    const names = await readdir(join(dir, 'refs'), { recursive: true });
    const packed = await readFile(join(dir, 'packed-refs'), 'utf8');
    const log = await readFile(join(dir, 'logs', MAIN), 'utf8').catch(() => '');
    return { names: names.toSorted(), packed, log };
  };
  const before = await files();
  const trace = join(repo, 'trace');
  await fetch({ GIT_TRACE: trace });
  const after = await files();
  assert.deepEqual(after, before);
  const commands = await readFile(trace, 'utf8');
  assert.equal(commands.match(/run_command:.*git-upload-pack /g)?.length, 1);

  const old = git(host, ['rev-parse', 'main']);
  const main = advance();
  await fetch();
  assert.deepEqual(tracked(), hosted());
  const { log } = await files();
  const last = log.trimEnd().split('\n').at(-1);
  assert.ok(last?.startsWith(`${old} ${main} `), last);
});

for (const { name, defaultBranch, ref } of [
  { name: 'the default branch', defaultBranch: 'main', ref: MAIN },
  { name: "the host's default", defaultBranch: null, ref: HEAD },
]) {
  it(`shows a review all commits of a job that changed ${name} in the clone`, async t => {
    const h = await createExecutorHarness();
    const options = await reviewOptions(h.paths.home);
    const executor = h.executor(options);
    cleanupExecutors(t, h, executor);
    const { host } = await cloned(t);
    await h.services.projects.create({
      name: 'site',
      sourceKind: 'git',
      source: pathToFileURL(host).href,
      defaultBranch,
    });
    const actor = { by: 'test' };
    const input = {
      project: 'site',
      title: 'work',
      prompt: 'verify',
      provider: /** @type {const} */ ('claude'),
    };
    const commit = git(host, ['rev-parse', 'work']);
    const parents = [];
    for (let i = 0; i < 2; i++) {
      const parent = await h.services.queue.enqueue(
        { ...input, metadata: { commit } },
        actor
      );
      await h.services.queue.cancel(parent.id, actor);
      parents.push(parent.id);
    }
    await executor.start();
    /**
     * @param {string} parentId - Reviewed work
     * @returns {Promise<any>}
     */
    const review = async parentId => {
      const job = await h.services.queue.enqueue(
        { ...input, kind: 'review', mode: 'ro', parentId },
        actor
      );
      const done = await waitForState(h.services, job.id, [
        'succeeded',
        'failed',
        'parked',
      ]);
      assert.equal(done.state, 'succeeded', String(done.error));
      return done.metadata.reviewFiles;
    };
    const files = ['first.js', 'second.js'];
    const first = await review(parents[0]);
    assert.deepEqual(first, files);
    const clone = h.paths.repo('site');
    git(clone, ['update-ref', 'refs/heads/mine', `${commit}~1`]);
    git(clone, ['symbolic-ref', ref, 'refs/heads/mine']);
    const second = await review(parents[1]);
    assert.deepEqual(second, files);
  });
}

for (const selected of ['next', 'origin/next']) {
  it(`retains the selected remote branch on retry (${selected})`, async t => {
    const { checkout, context, fetch, host, repo } = await cloned(t);
    git(host, ['branch', 'next', 'main']);
    if (selected === 'origin/next') {
      git(host, ['branch', selected, 'work']);
    }
    await fetch();
    const fields = {
      id: 'j_retry',
      mode: /** @type {const} */ ('rw'),
      baseRef: 'origin/next',
    };
    const first = await checkout(fields);
    assert.equal(first.workspace.checkedOutBase, selected);

    const retry = await checkout(fields);
    assert.equal(retry.workspace.created, false);
    assert.equal(retry.workspace.checkedOutBase, selected);
    assert.equal(retry.workspace.baseCommit, first.workspace.baseCommit);

    if (selected === 'next') {
      git(host, ['branch', 'origin/next', 'work']);
    } else {
      git(host, ['branch', '-D', 'origin/next']);
    }
    await fetch();
    const retained = await checkout(fields);
    assert.equal(retained.workspace.checkedOutBase, selected);
    assert.equal(retained.workspace.baseCommit, first.workspace.baseCommit);

    context.sources.set(repo, pathToFileURL(join(host, 'replacement')).href);
    const remapped = await checkout(fields);
    assert.equal(remapped.workspace.checkedOutBase, undefined);
  });
}
