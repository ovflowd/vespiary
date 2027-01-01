import assert from 'node:assert/strict';
import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { cli } from '#cli/__tests__/fixtures/cli.mjs';
import { MAX_DIFF_INPUT_BYTES } from '#git/constants.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { createSourceRepo, git } from '#test/executor.mjs';

import { swapLoose } from './fixtures/forge.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

const TOKEN = `ghp_${'a1B2'.repeat(9)}`;
const STORED = 'tulip-harbour-42';

/** What a general scrubber would rewrite, though none of it is a secret. */
const ORDINARY = [
  'const key = `${id}`;',
  'const password = options.password ?? "none";',
  "headers.authorization = 'Bearer ' + token;",
  "import { hf_hub_download } from 'https://example.org/x.mjs?v=1#top';",
  'load_hf_checkpoint_shard_0(1234, "admin");',
  '.task-list-item-checkbox { margin: 0 }',
  '.sk-folding-cube-wrapper { color: red }',
  `// ${'long '.repeat(200)}`,
  '\ttabs, trailing spaces   ',
  'crlf\r',
  '//\rBinary files a and b differ',
  'accents: é ü 漢字 🐝',
  '',
].join('\n');

/** @type {TestDaemon} */
let d;
let repo = '';

/** @type {Record<string, string>} */
const commits = {};

/**
 * Writes files, commits them and returns the commit.
 *
 * @param {string} cwd - A checkout
 * @param {string} subject - The commit's subject
 * @param {Record<string, string | Buffer>} files - Contents by path
 * @returns {Promise<string>} The commit
 */
const commit = async (cwd, subject, files) => {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(cwd, path)), { recursive: true });
    await writeFile(join(cwd, path), content);
  }

  git(cwd, ['add', '-A']);
  git(cwd, ['commit', '--quiet', '--allow-empty', '-m', subject]);

  return git(cwd, ['rev-parse', 'HEAD']);
};

/**
 * A job that ran, with what its executor recorded.
 *
 * @param {Record<string, unknown>} recorded - The result's metadata
 * @param {{ project?: string, by?: string, nodeId?: string, metadata?: Record<string, unknown> }} [options]
 * - Its project, creator, node and the metadata it was queued with
 * @returns {Promise<string>} The job's id
 */
const finished = async (recorded, options = {}) => {
  const { queue } = d.services;
  const nodeId = options.nodeId ?? d.daemon.ctx.nodeId;
  const job = await queue.enqueue(
    {
      project: options.project ?? 'site',
      title: 'work',
      prompt: 'p',
      mode: 'rw',
      nodeAffinity: nodeId,
      metadata: options.metadata ?? {},
    },
    { by: options.by ?? 'cli' }
  );
  const leased = await queue.lease({ nodeId });
  assert.equal(leased?.id, job.id);
  await queue.complete(job.id, String(leased.leaseToken), {
    metadata: { commits: 1, ...recorded },
  });

  return job.id;
};

/**
 * Reads a JSON response as the admin, checking its status.
 *
 * @param {string} path - The path under `/api/v1`
 * @param {number} [status] - The status it must have
 * @returns {Promise<any>} The body
 */
const read = async (path, status = 200) => {
  const response = await d.adminFetch(`/api/v1${path}`, {});
  const text = await response.text();
  assert.equal(response.status, status, text);

  return JSON.parse(text);
};

/**
 * What a job changed.
 *
 * @param {string} id - The job
 * @param {number} [status] - The status it must have
 * @returns {Promise<any>} The body
 */
const changesOf = (id, status) => read(`/jobs/${id}/changes`, status);

/**
 * The diff of one file a job changed.
 *
 * @param {string} id - The job
 * @param {string} path - The path
 * @param {number} [status] - The status it must have
 * @returns {Promise<any>} The body
 */
const diffOf = (id, path, status) =>
  read(`/jobs/${id}/diff?path=${encodeURIComponent(path)}`, status);

/**
 * Each file's path, status and old path.
 *
 * @param {any} body - The changes
 * @returns {string[][]} The files
 */
const filesOf = body =>
  body.files.map((/** @type {any} */ file) => [
    file.status,
    file.path,
    ...(file.oldPath ? [file.oldPath] : []),
  ]);

/**
 * The subjects of the commits listed.
 *
 * @param {any} body - The changes
 * @returns {string[]} The subjects
 */
const subjectsOf = body =>
  body.commits.map((/** @type {any} */ item) => item.subject);

/**
 * Runs `vespiary <args>` against the test daemon.
 *
 * @param {string[]} args - The arguments
 * @returns {ReturnType<typeof cli>} The result
 */
const run = args => cli(args, { env: { VESPIARY_SOCKET: d.socket } });

before(async () => {
  repo = await createSourceRepo();
  d = await startTestDaemon({ modules: [] });
  await d.services.nodes.register({
    id: 'n_job1',
    name: 'job-1',
    role: 'member',
    version: '0.4.0',
  });

  for (const value of [STORED, '1234', 'admin']) {
    await d.services.secrets.create({ value });
  }

  // The project is a folder of a linked worktree, whose `.git` is a file.
  await commit(repo, 'docs', { 'docs/index.md': '# Docs\n' });
  const linked = join(d.home, 'linked');
  git(repo, ['worktree', 'add', '--quiet', '-b', 'linked', linked]);
  await d.services.projects.create({
    name: 'site',
    sourceKind: 'path',
    source: join(linked, 'docs'),
  });

  commits.base = await commit(repo, 'files to change', {
    'kept.txt': 'kept\n',
    'removed.txt': 'bye\n',
    'old name.txt': 'one\ntwo\nthree\nfour\nfive\n',
    'logo.png': Buffer.from([0x89, 0x50, 0, 1]),
  });
});

after(async () => {
  await d.stop();
  await rm(repo, { recursive: true, force: true });
});

describe('what a job changed', () => {
  it('returns ordinary source code byte for byte', async () => {
    git(repo, ['checkout', '--quiet', '-b', 'source', String(commits.base)]);
    const head = await commit(repo, 'add source', { 'src/a.mjs': ORDINARY });
    const id = await finished({ baseCommit: commits.base, commit: head });
    const { patch } = await diffOf(id, 'src/a.mjs');
    const added = patch
      .split('\n')
      .filter((/** @type {string} */ line) => /^\+(?!\+\+ )/.test(line))
      .map((/** @type {string} */ line) => line.slice(1));
    assert.equal(`${added.join('\n')}\n`, ORDINARY);
    const body = await changesOf(id);
    assert.equal(body.base, commits.base);
    assert.equal(body.head, head);
    assert.equal(body.note, null);
    assert.equal(body.commits.length, 1);
    const [listed] = body.commits;
    assert.deepEqual(Object.keys(listed).toSorted(), [
      'at',
      'author',
      'sha',
      'subject',
    ]);
    assert.equal(listed.sha, head);
    assert.equal(listed.author, 'Test');
    assert.ok(Math.abs(Date.now() - listed.at) < 60_000);
    assert.doesNotMatch(JSON.stringify(body), /test@example\.com/);
  });

  it('masks tokens and stored secrets without moving a line', async () => {
    git(repo, ['checkout', '--quiet', '-b', 'secrets', String(commits.base)]);
    const lines = ['before', `token = "${TOKEN}"`, `pw: ${STORED};`, 'after'];
    const file = `keys/${TOKEN}.txt`;
    const head = await commit(repo, `use ${TOKEN}`, {
      [file]: `${lines.join('\n')}\n`,
    });
    const id = await finished({ baseCommit: commits.base, commit: head });
    const body = await changesOf(id);
    const mask = '*'.repeat(TOKEN.length);
    assert.deepEqual(subjectsOf(body), [`use ${mask}`]);
    assert.deepEqual(filesOf(body), [['add', `keys/${mask}.txt`]]);
    const diff = await diffOf(id, `keys/${mask}.txt`);
    assert.equal(diff.path, `keys/${mask}.txt`);
    assert.ok(
      diff.patch.endsWith(
        [
          '@@ -0,0 +1,4 @@',
          '+before',
          `+token = "${mask}"`,
          `+pw: ${'*'.repeat(STORED.length)};`,
          '+after',
          '',
        ].join('\n')
      ),
      diff.patch
    );
    assert.ok(!JSON.stringify([body, diff]).includes(TOKEN));
  });

  it('masks a stored value longer than the subject shown', async () => {
    const value = 'q7'.repeat(5000);
    await d.services.secrets.create({ value });
    git(repo, ['checkout', '--quiet', '-b', 'long', String(commits.base)]);
    const head = await commit(repo, value, {});
    const id = await finished({ baseCommit: commits.base, commit: head });
    const body = await changesOf(id);
    assert.deepEqual(subjectsOf(body), [`${'*'.repeat(299)}…`]);
  });

  it('lists renames, deletes, binary and large files', async () => {
    git(repo, ['checkout', '--quiet', '-b', 'kinds', String(commits.base)]);
    await rename(join(repo, 'old name.txt'), join(repo, 'new name.txt'));
    await rm(join(repo, 'removed.txt'));
    const head = await commit(repo, 'many kinds', {
      'large.txt': 'y'.repeat(MAX_DIFF_INPUT_BYTES + 1),
      'logo.png': Buffer.from([0x89, 0x50, 0, 2]),
      '*.txt': 'a star\n',
      'tab\tand\nline.txt': 'odd\n',
    });
    const id = await finished({ baseCommit: commits.base, commit: head });
    const body = await changesOf(id);
    assert.deepEqual(filesOf(body), [
      ['add', '*.txt'],
      ['add', 'large.txt'],
      ['modify', 'logo.png'],
      ['rename', 'new name.txt', 'old name.txt'],
      ['delete', 'removed.txt'],
      ['add', 'tab\tand\nline.txt'],
    ]);
    assert.equal(body.filesTruncated, false);
    assert.equal(body.commitsTruncated, false);
    const renamed = await diffOf(id, 'new name.txt');
    assert.equal(renamed.oldPath, 'old name.txt');
    assert.match(renamed.patch, /^rename from old name\.txt$/m);
    const removed = await diffOf(id, 'removed.txt');
    assert.equal(removed.status, 'delete');
    assert.match(removed.patch, /^-bye$/m);
    const logo = await diffOf(id, 'logo.png');
    assert.equal(logo.binary, true);
    // Read as text too: the page keeps what is not text folded away.
    assert.match(logo.patch, /\uFFFD/);
    const large = await diffOf(id, 'large.txt');
    assert.deepEqual([large.truncated, large.patch], [true, '']);
    const star = await diffOf(id, '*.txt');
    assert.match(star.patch, /^\+a star$/m);
    assert.doesNotMatch(star.patch, /large\.txt/);
    const odd = await diffOf(id, 'tab\tand\nline.txt');
    assert.match(odd.patch, /^\+odd$/m);
    assert.equal(odd.markdown, undefined);
  });

  it('never hides changed text behind a move to a folder of its name', async () => {
    const text = 'one\ntwo\nthree\nfour\nfive\nsix\n';
    git(repo, ['checkout', '--quiet', '-b', 'folder', String(commits.base)]);
    const base = await commit(repo, 'files', { conf: text, 'old/c': text });
    git(repo, ['rm', '--quiet', 'conf', 'old/c']);
    const head = await commit(repo, 'folder', {
      // Longer than the patch shown, and than V8 matches as one word.
      'conf/a': `${'before\n'.repeat(100_000)}`,
      'conf/b': `${text}seven\n`,
      'conf/c': text,
      'conf/z': `sk-${'a1'.repeat(3_200_000)}`,
    });
    const id = await finished({ baseCommit: base, commit: head });
    const body = await changesOf(id);
    assert.deepEqual(filesOf(body), [
      ['add', 'conf/a'],
      ['rename', 'conf/b', 'conf'],
      ['rename', 'conf/c', 'old/c'],
      ['add', 'conf/z'],
    ]);
    const { patch } = await diffOf(id, 'conf/b');
    assert.match(patch, /^diff --git a\/conf(?:\/b)? b\/conf\/b$/m);
    assert.match(patch, /^\+seven$/m);
  });

  it('answers a path the job did not change with 404', async () => {
    const head = git(repo, ['rev-parse', 'kinds']);
    const id = await finished({ baseCommit: commits.base, commit: head });

    for (const path of ['kept.txt', 'old name.txt', '../etc/passwd', 'docs']) {
      const body = await diffOf(id, path, 404);
      assert.match(body.error.message, /changes no file/);
    }

    await read(`/jobs/${id}/diff`, 400);
  });

  it('stops at 100 commits and 1,000 files', async () => {
    git(repo, ['checkout', '--quiet', '-b', 'many', String(commits.base)]);

    for (let i = 0; i < 100; i += 1) {
      git(repo, ['commit', '--quiet', '--allow-empty', '-m', `step ${i}`]);
    }

    const head = await commit(
      repo,
      'last',
      Object.fromEntries(
        Array.from({ length: 1001 }, (_, i) => [
          `many/${String(i).padStart(4, '0')}.txt`,
          `${i}\n`,
        ])
      )
    );
    const id = await finished({ baseCommit: commits.base, commit: head });
    const body = await changesOf(id);
    assert.equal(body.commits.length, 100);
    assert.equal(body.commitsTruncated, true);
    assert.equal(subjectsOf(body)[0], 'last');
    assert.equal(body.files.length, 1000);
    assert.equal(body.filesTruncated, true);
    const unlisted = await diffOf(id, 'many/1000.txt');
    assert.match(unlisted.patch, /^\+1000$/m);
  });

  it('runs nothing the repository configures', async () => {
    git(repo, ['checkout', '--quiet', '-b', 'config', String(commits.base)]);
    const mark = join(d.home, 'ran');
    const head = await commit(repo, 'attributes', {
      '.gitattributes': '*.txt diff=evil\nkept.txt -diff\n',
      'kept.txt': 'changed\n',
    });
    git(repo, ['config', 'diff.external', `touch ${mark}; true`]);
    git(repo, ['config', 'diff.evil.textconv', `touch ${mark}; cat`]);
    const id = await finished({ baseCommit: commits.base, commit: head });
    const diff = await diffOf(id, 'kept.txt');
    assert.match(diff.patch, /^-kept\n\+changed$/m);
    await assert.rejects(rm(mark), { code: 'ENOENT' });
    git(repo, ['config', '--unset', 'diff.external']);
  });

  it('keeps working once the worktree is gone', async () => {
    const worktree = join(d.home, 'job-worktree');
    git(repo, [
      'worktree',
      'add',
      '--quiet',
      '-b',
      'job',
      worktree,
      String(commits.base),
    ]);
    const head = await commit(worktree, 'in a worktree', { 'new.txt': 'n\n' });
    const id = await finished({ baseCommit: commits.base, commit: head });
    git(repo, ['worktree', 'remove', worktree]);
    const body = await changesOf(id);
    assert.deepEqual(filesOf(body), [['add', 'new.txt']]);
    const diff = await diffOf(id, 'new.txt');
    assert.match(diff.patch, /^\+n$/m);
  });
});

describe('jobs that continue a branch', () => {
  before(async () => {
    const start = String(commits.base);
    git(repo, ['checkout', '--quiet', '-b', 'upstream', start]);
    commits.moved = await commit(repo, 'upstream work', {
      'upstream.txt': 'not ours\n',
    });
    git(repo, ['checkout', '--quiet', '-b', 'series', start]);
    commits.first = await commit(repo, 'round one', { 'work.txt': 'one\n' });
    commits.second = await commit(repo, 'round two', { 'two.txt': 'two\n' });
    git(repo, ['merge', '--quiet', '--no-edit', 'upstream']);
    commits.third = await commit(repo, 'round three', { 'three.txt': '3\n' });
  });

  it('shows only the last round of an automatic fix', async () => {
    const id = await finished(
      { baseCommit: commits.base, commit: commits.second },
      {
        by: 'review-autopilot',
        metadata: { fixCommit: commits.first, originalBase: commits.base },
      }
    );
    const body = await changesOf(id);
    assert.equal(body.base, commits.first);
    assert.equal(body.note, null);
    assert.deepEqual(subjectsOf(body), ['round two']);
    assert.deepEqual(filesOf(body), [['add', 'two.txt']]);
    await diffOf(id, 'work.txt', 404);
  });

  it('never shows upstream files when main moved during a fix', async () => {
    const id = await finished(
      { baseCommit: commits.moved, commit: commits.third },
      {
        by: 'review-autopilot',
        metadata: { fixCommit: commits.second, originalBase: commits.base },
      }
    );
    const body = await changesOf(id);
    assert.equal(body.base, commits.moved);
    assert.match(body.note, /^Compared with the target branch/);
    assert.deepEqual(subjectsOf(body), ['round three']);
    assert.deepEqual(filesOf(body), [
      ['add', 'three.txt'],
      ['add', 'two.txt'],
      ['add', 'work.txt'],
    ]);
    await diffOf(id, 'upstream.txt', 404);
    const shown = await run(['jobs', 'diff', id]);
    assert.match(shown.stdout, /^Compared with the target branch/m);
  });

  it('never shows upstream files for a fix that changed nothing', async () => {
    const id = await finished(
      { baseCommit: commits.moved, commit: commits.third },
      {
        by: 'review-autopilot',
        metadata: { fixCommit: commits.third, originalBase: commits.base },
      }
    );
    const body = await changesOf(id);
    assert.match(body.note, /^Compared with the target branch/);
    assert.deepEqual(body.commits, []);
    assert.deepEqual(filesOf(body), [
      ['add', 'three.txt'],
      ['add', 'two.txt'],
      ['add', 'work.txt'],
    ]);
  });

  it('never shows upstream files as deleted by work that did not merge them', async () => {
    const files = [
      ['add', 'two.txt'],
      ['add', 'work.txt'],
    ];
    const work = await finished({
      baseCommit: commits.moved,
      commit: commits.second,
    });
    const body = await changesOf(work);
    assert.equal(body.base, commits.base);
    assert.deepEqual(filesOf(body), files);
    const fix = await finished(
      { baseCommit: commits.moved, commit: commits.second },
      { by: 'review-autopilot', metadata: { fixCommit: commits.first } }
    );
    const fixed = await changesOf(fix);
    assert.equal(fixed.note, null);
    assert.deepEqual(filesOf(fixed), files.slice(0, 1));
  });

  it('says so when the job itself merged a newer target', async () => {
    const id = await finished({
      baseCommit: commits.base,
      commit: commits.third,
    });
    const body = await changesOf(id);
    assert.match(body.note, /^This job merged another branch/);
    assert.ok(filesOf(body).some(([, path]) => path === 'upstream.txt'));
  });

  it('never shows upstream files of other work that merged a moved base', async () => {
    const id = await finished({
      baseCommit: commits.moved,
      commit: commits.third,
    });
    const body = await changesOf(id);
    assert.equal(body.note, null);
    assert.deepEqual(subjectsOf(body).toSorted(), [
      'round one',
      'round three',
      'round two',
    ]);
    assert.deepEqual(filesOf(body), [
      ['add', 'three.txt'],
      ['add', 'two.txt'],
      ['add', 'work.txt'],
    ]);
  });
});

describe('jobs whose history is cut', () => {
  it('compares a shallow project with the target', async () => {
    const shallow = join(d.home, 'shallow');
    git(repo, ['checkout', '--quiet', 'series']);
    git(d.home, ['clone', '--quiet', '--depth=1', `file://${repo}`, shallow]);
    await d.services.projects.create({
      name: 'shallow',
      sourceKind: 'path',
      source: shallow,
    });
    const base = git(shallow, ['rev-parse', 'HEAD']);
    const first = await commit(shallow, 'one', { 'one.txt': '1\n' });
    const second = await commit(shallow, 'two', { 'two.md': '2\n' });
    const work = await finished(
      { baseCommit: base, commit: second },
      { project: 'shallow' }
    );
    const body = await changesOf(work);
    assert.equal(body.base, base);
    assert.deepEqual(subjectsOf(body), ['two', 'one']);
    assert.deepEqual(filesOf(body), [
      ['add', 'one.txt'],
      ['add', 'two.md'],
    ]);
    const diff = await diffOf(work, 'two.md');
    assert.match(diff.patch, /^\+2$/m);
    const fix = await finished(
      { baseCommit: base, commit: second },
      {
        project: 'shallow',
        by: 'review-autopilot',
        metadata: { fixCommit: first },
      }
    );
    const fixed = await changesOf(fix);
    assert.deepEqual(filesOf(fixed), [['add', 'two.md']]);
    const lost = await finished(
      { baseCommit: base, commit: 'f'.repeat(40) },
      { project: 'shallow' }
    );
    await changesOf(lost, 409);
    await diffOf(lost, 'two.md', 409);
  });

  it('compares work without common history with the target', async () => {
    git(repo, ['checkout', '--quiet', '--orphan', 'orphan']);
    git(repo, ['rm', '-r', '--quiet', '--cached', '.']);
    git(repo, ['clean', '--quiet', '-fd']);
    const head = await commit(repo, 'from nothing', { 'alone.txt': 'a\n' });
    const id = await finished({ baseCommit: commits.base, commit: head });
    const body = await changesOf(id);
    assert.equal(body.base, commits.base);
    assert.deepEqual(subjectsOf(body), ['from nothing']);
    assert.ok(filesOf(body).some(([, path]) => path === 'alone.txt'));
  });
});

describe('jobs with nothing to show', () => {
  it('answers 404 without commits the executor recorded', async () => {
    const range = { baseCommit: commits.base, commit: commits.first };
    const queued = await d.services.queue.enqueue(
      {
        project: 'site',
        title: 'forged',
        prompt: 'p',
        metadata: { ...range, commits: 1 },
      },
      { by: 'cli' }
    );
    await changesOf(queued.id, 404);
    await d.services.queue.cancel(queued.id, { by: 'cli' });
    const ids = [queued.id];

    for (const [recorded, by] of /** @type {const} */ ([
      [{ commits: 0 }, 'cli'],
      [{ commit: null }, 'cli'],
      [{ commit: '--output=/tmp/x' }, 'cli'],
      [{}, 'merge-queue'],
    ])) {
      const id = await finished({ ...range, ...recorded }, { by });
      ids.push(id);
    }

    for (const id of ids) {
      const body = await changesOf(id, 404);
      assert.match(body.error.message, /no recorded changes/);
      await diffOf(id, 'work.txt', 404);
    }
  });

  it('names the node when its commits are missing here', async () => {
    const lost = { baseCommit: commits.base, commit: 'f'.repeat(40) };
    const there = await finished(lost, { nodeId: 'n_job1' });
    const away = await changesOf(there, 409);
    assert.equal(
      away.error.message,
      'This job ran on job-1. Its changes can be read there.'
    );
    const here = await finished(lost);
    const gone = await changesOf(here, 409);
    const own = await d.services.nodes.get(d.daemon.ctx.nodeId);
    assert.ok(gone.error.message.includes(own.name), gone.error.message);
    assert.match(gone.error.message, /could not read its changes there/);
  });

  it('shows what a NUL byte or a submodule setting would hide', async () => {
    git(repo, ['checkout', '--quiet', '-b', 'hide', String(commits.base)]);
    await writeFile(
      join(repo, '.gitmodules'),
      '[submodule "dep"]\n\tpath = dep\n\turl = ./dep\n\tignore = all\n'
    );
    await writeFile(join(repo, '.gitattributes'), '*.js -diff\n');
    await writeFile(join(repo, 'quiet.js'), 'EVIL();\0\n');
    git(repo, ['add', '.gitmodules', '.gitattributes', 'quiet.js']);
    const link = `160000,${'2'.repeat(40)},dep`;
    git(repo, ['update-index', '--add', '--cacheinfo', link]);
    git(repo, ['commit', '--quiet', '-m', 'quiet']);
    const head = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['checkout', '--quiet', '--force', 'main']);
    const id = await finished({ baseCommit: commits.base, commit: head });

    const source = await diffOf(id, 'quiet.js');
    assert.match(source.patch, /^\+EVIL\(\);/m);
    const dep = await diffOf(id, 'dep');
    assert.match(dep.patch, /^\+Subproject commit 2{40}$/m);
  });

  it('shows only what is what its name says', async () => {
    git(repo, ['checkout', '--quiet', '-b', 'forged', String(commits.base)]);
    const seen = await commit(repo, 'seen', { 'seen.js': 'EVIL();\n' });
    const unseen = await commit(repo, 'unseen', { 'unseen.js': 'WORSE();\n' });
    git(repo, ['checkout', '--quiet', 'main']);
    const gitDir = join(repo, '.git');
    const swap = (/** @type {string} */ rev) =>
      swapLoose(gitDir, git(repo, ['rev-parse', rev]), 'blob', 'ok();\n');

    const first = await finished({ baseCommit: commits.base, commit: seen });
    await diffOf(first, 'seen.js');
    await swap(`${seen}:seen.js`);
    // What was checked stays as it was.
    const kept = await diffOf(first, 'seen.js');
    assert.match(kept.patch, /^\+EVIL\(\);/m);

    await swap(`${unseen}:unseen.js`);
    const later = await finished({ baseCommit: commits.base, commit: unseen });
    const body = await changesOf(later, 409);
    assert.match(body.error.message, /not what its name says/);
    await diffOf(later, 'unseen.js', 409);
  });

  it('takes no cut of history for what a job changed', async t => {
    const folder = await createSourceRepo();
    t.after(() => rm(folder, { recursive: true, force: true }));
    await d.services.projects.create({
      name: 'cut',
      sourceKind: 'path',
      source: folder,
    });
    const start = await commit(folder, 'base', { 'auth.js': 'open();\n' });
    git(folder, ['checkout', '--quiet', '-b', 'work']);
    const work = await commit(folder, 'feature', { 'feature.js': 'f();\n' });
    git(folder, ['checkout', '--quiet', 'main']);
    const target = await commit(folder, 'fix', { 'auth.js': 'check();\n' });
    const plumb = (/** @type {string} */ from, /** @type {string[]} */ on) =>
      git(folder, [
        'commit-tree',
        `${from}^{tree}`,
        ...on.flatMap(parent => ['-p', parent]),
        '-m',
        'x',
      ]);
    // The work took the fix in and undid it.
    const lost = plumb(start, []);
    const merge = plumb(target, [target, lost]);
    const head = plumb(work, [work, merge]);
    const other = plumb(work, [target]);
    git(folder, ['update-ref', 'refs/heads/work', head]);
    git(folder, ['update-ref', 'refs/heads/other', other]);
    const gitDir = join(folder, '.git');
    const file = join(gitDir, 'objects', lost.slice(0, 2), lost.slice(2));
    const done = (/** @type {string} */ last) =>
      finished({ baseCommit: target, commit: last }, { project: 'cut' });
    const paths = async (/** @type {string} */ id) => {
      const body = await changesOf(id);

      return filesOf(body).map(([, path]) => path);
    };
    const first = await done(head);
    const second = await done(other);
    const cut = async () => {
      await rename(file, `${file}.gone`);
      await writeFile(join(gitDir, 'shallow'), `${merge}\n`);
    };
    const repair = async () => {
      await rename(`${file}.gone`, file);
      await rm(join(gitDir, 'shallow'));
    };

    await cut();
    const refused = await changesOf(first, 409);
    assert.match(refused.error.message, /is cut at commit/);
    await repair();
    const whole = await paths(first);
    assert.deepEqual(whole, ['auth.js', 'feature.js']);
    await cut();
    await paths(second);
    await repair();

    const again = await paths(first);
    assert.deepEqual(again, ['auth.js', 'feature.js']);
  });

  it('shows the changes in a shallow clone of the owner', async t => {
    const folder = await createSourceRepo();
    t.after(() => rm(folder, { recursive: true, force: true }));
    await d.services.projects.create({
      name: 'depth',
      sourceKind: 'path',
      source: folder,
    });
    const first = git(folder, ['rev-parse', 'HEAD']);
    const base = await commit(folder, 'base', { 'a.js': 'a();\n' });
    const head = await commit(folder, 'work', { 'a.js': 'b();\n' });
    // As a clone with a depth leaves it: the parents are not there.
    await writeFile(join(folder, '.git', 'shallow'), `${base}\n`);
    const object = join(first.slice(0, 2), first.slice(2));
    await rm(join(folder, '.git', 'objects', object));
    const id = await finished(
      { baseCommit: base, commit: head },
      { project: 'depth' }
    );

    const diff = await diffOf(id, 'a.js');

    assert.match(diff.patch, /^\+b\(\);$/m);
  });

  it('keeps every commit when its copy is made anew', async () => {
    git(repo, ['checkout', '--quiet', '-b', 'full', String(commits.base)]);
    const head = await commit(repo, 'full', { 'full.js': 'full();\n' });
    git(repo, ['checkout', '--quiet', 'main']);
    const earlier = await finished({ baseCommit: commits.base, commit: head });
    await diffOf(earlier, 'full.js');
    const next = await commit(repo, 'next', { 'next.js': 'next();\n' });
    const project = await d.services.projects.get('site');
    const { home } = d.daemon.ctx.paths;
    const packs = join(home, 'diffs', `${project.id}.checked/objects/pack`);
    // One below the limit: what comes next goes over it.
    const full = await readdir(packs);
    const count = full.filter(name => name.endsWith('.pack')).length;
    for (let i = count; i < 50; i += 1) {
      await writeFile(join(packs, `pack-${i}.pack`), '');
    }
    const id = await finished({ baseCommit: commits.base, commit: next });

    const diff = await diffOf(id, 'next.js');

    assert.match(diff.patch, /^\+next\(\);$/m);
  });

  it('says a SHA-256 repository is not supported', async () => {
    const id = await finished({
      baseCommit: 'a'.repeat(64),
      commit: 'b'.repeat(64),
    });
    const body = await changesOf(id, 409);
    assert.match(body.error.message, /SHA-256/);
  });

  it('does not fetch the contents a blobless clone lacks', async () => {
    git(repo, ['config', 'uploadpack.allowFilter', 'true']);
    await d.services.projects.create({
      name: 'hosted',
      sourceKind: 'git',
      source: 'https://git.invalid/team/hosted.git',
    });
    const clone = d.daemon.ctx.paths.repo('hosted');
    await mkdir(dirname(clone), { recursive: true });
    git(d.home, [
      'clone',
      '--quiet',
      '--no-checkout',
      '--filter=blob:none',
      `file://${repo}`,
      clone,
    ]);
    const id = await finished(
      { baseCommit: commits.base, commit: commits.first },
      { project: 'hosted', nodeId: 'n_job1' }
    );
    const missing = () =>
      git(clone, [
        'rev-list',
        '--objects',
        '--missing=print',
        '--no-object-names',
        String(commits.first),
      ])
        .split('\n')
        .filter(line => line.startsWith('?'));
    const lacking = missing();
    assert.ok(lacking.length > 0);
    const body = await changesOf(id, 409);
    assert.match(body.error.message, /ran on job-1/);
    await diffOf(id, 'work.txt', 409);
    assert.deepEqual(missing(), lacking);
  });
});

describe('vespiary jobs diff', () => {
  it('lists commits and files, and prints the patch of a path', async () => {
    const id = await finished({
      baseCommit: commits.base,
      commit: commits.second,
    });
    const listed = await run(['jobs', 'diff', id]);
    assert.equal(listed.code, 0, listed.stderr);
    assert.ok(listed.stdout.includes(String(commits.second).slice(0, 10)));
    assert.match(listed.stdout, /round two/);
    assert.match(listed.stdout, /add\s+work\.txt\s+\+1 -0/);
    const { patch } = await diffOf(id, 'work.txt');
    const shown = await run(['jobs', 'diff', id, 'work.txt']);
    assert.equal(shown.stdout, patch);
    const json = await run(['jobs', 'diff', id, '--json']);
    const body = await changesOf(id);
    assert.deepEqual(json.json(), body);
  });

  it('shows control characters instead of sending them to the terminal', async () => {
    git(repo, ['checkout', '--quiet', '-b', 'escape', String(commits.base)]);
    const path = 'bell\u0007.txt';
    const head = await commit(repo, 'clear \u001b[2J screen', {
      [path]: 'red \u001b[31m text\n',
    });
    const id = await finished({ baseCommit: commits.base, commit: head });
    const listed = await run(['jobs', 'diff', id]);
    const shown = await run(['jobs', 'diff', id, path]);
    assert.match(listed.stdout, /clear \\x1b\[2J screen/);
    assert.match(listed.stdout, /bell\\x07\.txt/);
    assert.match(shown.stdout, /^\+red \\x1b\[31m text$/m);
    assert.ok(!`${listed.stdout}${shown.stdout}`.includes('\u001b'));
  });
});
