/** @import { Paths } from '#core/types.d.ts' */
/** @import { Logger } from 'pino' */
/** @import { WorkspaceManager } from '../workspace-types.d.ts' */
/** @import { Job as JobType } from '#services/types.d.ts' */

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs, {
  chmod,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { it } from 'node:test';

import { SOURCE_BRANCH } from '#sources/constants.mjs';
import { sourcesDir } from '#sources/credentials.mjs';
import { createSourceGit } from '#sources/git.mjs';
import { git } from '#test/executor.mjs';
import { TEST_COMMIT } from '#test/remote.mjs';

import { removeHistory } from '../review-history.mjs';
import { restoreBuiltinsAfter } from './fixtures/builtin-mocks.mjs';
import { jailHome, jailJob } from './fixtures/jail-home.mjs';

/** @import { TestContext } from 'node:test' */
/** @import { Project } from '#services/types.d.ts' */
/** @import { FinalizeInput, Workspace } from '../types.d.ts' */

const REMOVED = 'removed before the job began\n';
const LARGE = randomBytes(3 * 1024 * 1024);
const ODD = ['in  side', '-dash', "quo'te", 'räksmörgås ☃.txt', 'two\nlines'];

/**
 * A project on a file server whose jobs have a user of their own, with one
 * earlier snapshot, and a job that changed files in it.
 *
 * @param {TestContext} t - Cleanup
 * @param {string} name - Project name
 * @returns {Promise<{ project: Project; repo: string; base: string; pull: (files: Record<string, string | Buffer>) => Promise<string>; work: (id: string, edit: (root: string) => Promise<void>, fields?: object) => Promise<{ commit: string; branch: string | null; }>; review: (id: string, reviewCommit: string, reviewBase?: string, parentId?: string | null) => Promise<Workspace>; home: string; root: string; paths: Paths; deps: { paths: Paths; env: Record<string, string>; log: Logger; isolated: boolean; }; manager: WorkspaceManager; prepare: (id: string, fields?: Partial<JobType>, auth?: Record<string, string>) => Promise<Workspace>; }>}
 */
const setup = async (t, name = 'site') => {
  const h = await jailHome(t, { sandbox: false });
  assert.ok(h);
  const { paths, deps, manager } = h;
  const project = /** @type {Project} */ (
    /** @type {unknown} */ ({
      id: `p_${name}`,
      name,
      sourceKind: 'sftp',
      source: 'www',
      defaultBranch: null,
    })
  );
  const repo = paths.repo(name);
  const source = createSourceGit(deps.env);
  /**
   * @param {Record<string, string | Buffer>} files - A new snapshot
   * @returns {Promise<string>}
   */
  const pull = async files => {
    const before = await readdir(repo);
    for (const entry of before) {
      if (entry !== '.git') {
        await rm(join(repo, entry));
      }
    }
    for (const [file, content] of Object.entries(files)) {
      await writeFile(join(repo, file), content);
    }
    await source.run(['add', '--all', '--force', '--', '.'], { cwd: repo });
    await source.run([...TEST_COMMIT, 'commit', '-qm', 'Snapshot'], {
      cwd: repo,
    });
    const head = await source.run(['rev-parse', 'HEAD'], { cwd: repo });
    return head.trim();
  };
  await mkdir(repo, { mode: 0o700 });
  await source.run(['init', '-q', `--initial-branch=${SOURCE_BRANCH}`], {
    cwd: repo,
  });
  await pull({ 'old.txt': REMOVED });
  const base = await pull({
    'page.txt': 'one\r\ntwo\r\n',
    '.gitattributes': '* text=auto eol=lf\n',
    'large.bin': LARGE,
  });

  /**
   * @param {string} id - Job
   * @param {(root: string) => Promise<void>} edit - What its agent does
   * @param {object} [fields] - More of the job
   * @returns {Promise<{ commit: string; branch: string | null; }>}
   */
  const work = async (id, edit, fields) => {
    const job = jailJob(id, fields);
    const workspace = await manager.prepare(job, project);
    await edit(workspace.root);
    const done = await manager.finalize(
      /** @type {FinalizeInput} */ (
        /** @type {unknown} */ ({
          workspace,
          job,
          gitUser: { name: 'Vespiary', email: 'v@example.com' },
          signing: null,
          push: false,
        })
      )
    );
    assert.equal(done.error, null);
    return { commit: String(done.commit), branch: workspace.branch };
  };

  /**
   * @param {string} id - Job
   * @param {string} reviewCommit - What it reviews
   * @param {string} [reviewBase] - What it compares that with
   * @param {string | null} [parentId] - Whose work it is
   * @returns {Promise<Workspace>}
   */
  const review = async (id, reviewCommit, reviewBase, parentId = 'j_work') => {
    await mkdir(paths.job(id).dir, { recursive: true, mode: 0o700 });
    const job = jailJob(id, {
      projectId: project.id,
      kind: 'review',
      mode: 'ro',
      parentId,
      metadata: { reviewCommit, reviewBase },
    });
    return manager.prepare(job, project);
  };

  return { ...h, project, repo, base, pull, work, review };
};

/**
 * Closes the snapshot repository, as it is to jobs of another user.
 *
 * @param {string} repo - The repository
 * @returns {Promise<{ [Symbol.asyncDispose]: () => Promise<void>; }>}
 */
const close = async repo => {
  await chmod(repo, 0);
  return { [Symbol.asyncDispose]: () => chmod(repo, 0o700) };
};

/**
 * @param {string} root - A review's checkout
 * @returns {string[]}
 */
const history = root =>
  git(root, ['log', '--format=%H', 'HEAD']).split('\n').toReversed();

it('gives a review the changed files of a project whose repository is closed to jobs', async t => {
  const h = await setup(t);
  const bytes = randomBytes(64 * 1024);
  const { commit } = await h.work('j_work', async root => {
    await writeFile(join(root, 'page.txt'), 'one\r\nTWO\r\n');
    await writeFile(join(root, 'image.bin'), bytes);
    for (const name of ODD) {
      await writeFile(join(root, name), `${name}\n`);
    }
  });
  const review = await h.review('j_review', commit, h.base);
  await using _closed = await close(h.repo);

  const { root } = review;
  assert.deepEqual(history(root), [h.base, commit]);
  const expected = ['image.bin', 'page.txt', ...ODD].toSorted();
  const names = git(root, ['diff', '--name-only', '-z', h.base, commit]);
  assert.deepEqual(names.split('\0').filter(Boolean).toSorted(), expected);
  assert.deepEqual(review.reviewFiles?.toSorted(), expected);
  const changed = git(root, ['diff', h.base, commit, '--', 'page.txt']);
  assert.match(changed, /-two\r?\n\+TWO/);
  assert.equal(git(root, ['status', '--porcelain']), '');
  git(root, ['fsck', '--no-dangling']);
  const large = await readFile(join(root, 'large.bin'));
  assert.ok(large.equals(LARGE));
});

it('holds the agent instructions of the last pull, which no compared commit has', async t => {
  const h = await setup(t);
  const { commit } = await h.work('j_work', root =>
    writeFile(join(root, 'new.txt'), 'new\n')
  );
  const pulled = await h.pull({ 'AGENTS.md': 'ours\n' });
  const state = join(sourcesDir(h.paths.home), 'projects', h.project.id);
  await mkdir(state, { recursive: true });
  await writeFile(
    join(state, 'state.json'),
    JSON.stringify({ commit: pulled })
  );
  const { root, instructions } = await h.review('j_review', commit, h.base);
  await using _closed = await close(h.repo);
  assert.equal(instructions?.[0]?.path, 'AGENTS.md');
  const text = git(root, ['cat-file', 'blob', String(instructions?.[0]?.id)]);
  assert.equal(text, 'ours');
});

it('hands no instructions to a review that works in its checkout', async t => {
  const h = await setup(t);
  const { commit } = await h.work('j_work', root =>
    writeFile(join(root, 'new.txt'), 'new\n')
  );
  const { instructions } = await h.review('j_review', commit, h.base, null);
  assert.equal(instructions, undefined);
});

it('leaves out earlier snapshots, and lets jobs change nothing', async t => {
  const h = await setup(t);
  const { commit } = await h.work('j_work', root =>
    writeFile(join(root, 'new.txt'), 'new\n')
  );
  await chmod(h.repo, 0o750);
  const { root } = await h.review('j_review', commit, h.base);
  const closed = await stat(h.repo);
  assert.equal(closed.mode & 0o777, 0o700);
  const old = git(h.repo, ['rev-parse', `${h.base}~1:old.txt`]);
  assert.throws(() => git(root, ['cat-file', 'blob', old]));

  const pointer = await readFile(join(root, '.git'), 'utf8');
  const dir = join(h.paths.job('j_review').dir, 'history.git');
  assert.equal(pointer, `gitdir: ${dir}\n`);
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    const { mode } = await stat(join(entry.parentPath, entry.name));
    const wanted = entry.isDirectory() ? 0o750 : 0o440;
    assert.equal(mode & 0o777, wanted, entry.name);
  }
  const { mode } = await stat(dir);
  assert.equal(mode & 0o777, 0o750);
  const left = await readdir(join(h.repo, '.git'));
  assert.deepEqual(
    left.filter(name => name.startsWith('history-')),
    []
  );

  const cut = join(dirname(dir), 'history-cut');
  await mkdir(cut);
  await removeHistory(dirname(dir));
  await assert.rejects(stat(cut), { code: 'ENOENT' });
  await assert.rejects(stat(dir), { code: 'ENOENT' });
});

it('gives the review of a fix the commit that was reviewed before it', async t => {
  const h = await setup(t);
  const first = await h.work('j_work', root =>
    writeFile(join(root, 'new.txt'), 'wrong\n')
  );
  const second = await h.work(
    'j_fix',
    root => writeFile(join(root, 'new.txt'), 'right\n'),
    { metadata: { fixOf: 'j_work', fixCommit: first.commit } }
  );
  const { root } = await h.review('j_again', second.commit, first.commit);
  await using _closed = await close(h.repo);
  assert.deepEqual(history(root), [first.commit, second.commit]);
  assert.match(
    git(root, ['diff', first.commit, second.commit]),
    /-wrong\n\+right/
  );
});

it('starts a review without a recorded base at its snapshot', async t => {
  const h = await setup(t);
  const { commit } = await h.work('j_work', root =>
    writeFile(join(root, 'new.txt'), 'new\n')
  );
  const review = await h.review('j_review', commit);
  assert.deepEqual(history(review.root), [h.base, commit]);
});

it('compares with a commit that the reviewed one does not contain', async t => {
  const h = await setup(t);
  const one = await h.work('j_one', root =>
    writeFile(join(root, 'one.txt'), 'one\n')
  );
  const two = await h.work('j_two', root =>
    writeFile(join(root, 'two.txt'), 'two\n')
  );
  const { root } = await h.review('j_review', two.commit, one.commit);
  await using _closed = await close(h.repo);
  assert.deepEqual(history(root), [two.commit]);
  assert.equal(
    git(root, ['diff', '--name-status', one.commit, two.commit]),
    'D\tone.txt\nA\ttwo.txt'
  );
});

it('renews what an attempt that was cut off left', async t => {
  const h = await setup(t);
  const { commit } = await h.work('j_work', root =>
    writeFile(join(root, 'new.txt'), 'new\n')
  );
  /** @type {Workspace} */
  const first = await h.review('j_review', commit, h.base);
  const dir = join(h.paths.job('j_review').dir, 'history.git');
  await rename(join(dir, 'HEAD'), join(dir, 'gone'));
  const draft = join(h.repo, '.git', 'history-cut');
  await mkdir(join(draft, 'objects'), { recursive: true });

  const again = await h.review('j_review', commit, h.base);
  assert.equal(again.created, false);
  assert.equal(again.root, first.root);
  assert.deepEqual(history(again.root), [h.base, commit]);
  await assert.rejects(stat(draft), { code: 'ENOENT' });
});

it('stays closed to jobs while it is copied to another file system', async t => {
  const h = await setup(t);
  const { commit } = await h.work('j_work', root =>
    writeFile(join(root, 'new.txt'), 'new\n')
  );
  const { dir } = h.paths.job('j_review');
  const target = join(dir, 'history.git');
  const left = join(dir, 'history-cut');
  await mkdir(left, { recursive: true });
  /** @type {number[]} */
  const modes = [];
  const { rename: real } = fs;
  t.mock.method(
    fs,
    'rename',
    async (/** @type {string} */ from, /** @type {string} */ to) => {
      if (to === target && from.startsWith(h.repo)) {
        throw Object.assign(new Error('other device'), { code: 'EXDEV' });
      }
      if (to === target) {
        const { mode } = await stat(dirname(from));
        modes.push(mode & 0o777);
        await assert.rejects(stat(target), { code: 'ENOENT' });
      }
      await real(from, to);
    }
  );
  syncBuiltinESMExports();
  restoreBuiltinsAfter(t);

  const { root } = await h.review('j_review', commit, h.base);
  assert.deepEqual(modes, [0o700]);
  assert.deepEqual(history(root), [h.base, commit]);
  const { mode } = await stat(target);
  assert.equal(mode & 0o777, 0o750);
  const pack = join(target, 'objects', 'pack');
  const packs = await readdir(pack);
  for (const name of packs) {
    const file = await stat(join(pack, name));
    assert.equal(file.mode & 0o777, 0o440, name);
  }
  const names = await readdir(dir);
  assert.deepEqual(
    names.filter(name => name.startsWith('history')),
    ['history.git']
  );
});
