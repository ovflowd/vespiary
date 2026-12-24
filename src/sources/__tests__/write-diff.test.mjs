import assert from 'node:assert/strict';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { SESSION_COOKIE_INSECURE } from '#api/constants.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import {
  createFakeRemote,
  FAKE_HOST_KEY,
  FAKE_PRIVATE_KEY,
  TEST_COMMIT,
} from '#test/remote.mjs';
import { acknowledge } from '#test/terms.mjs';

import { MAX_DIFF_INPUT_BYTES, MAX_PATCH_BYTES } from '../constants.mjs';
import { fingerprintOf } from '../credentials.mjs';
import { parseNumstat } from '../diff.mjs';
import { createSourceGit } from '../git.mjs';
import { createSourcesModule } from '../index.mjs';
import { changeSet } from '../writes.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

/** @type {TestDaemon} */
let d;
/** @type {Awaited<ReturnType<typeof createFakeRemote>>} */
let server;
let writeId = '';
let projectId = '';
let worktree = '';
let host = 0;
/** @type {Record<string, Record<string, string>>} */
const sessions = {};

const git = createSourceGit();
const STYLE = Array.from({ length: 30 }, (_, i) => `.rule-${i} { margin: 0; }`)
  .join('\n')
  .concat('\n');

/**
 * The headers of a dashboard session of a new person.
 *
 * @param {string} name - The person's name
 * @param {any} person - Their roles and permissions
 * @returns {Promise<Record<string, string>>} The session's headers
 */
const sessionOf = async (name, person) => {
  const created = await d.services.people.create({ name, ...person });
  await d.services.webSessions.addCredential({
    id: `cred-${name}`,
    userLabel: `${name}'s laptop`,
    personId: created.id,
    publicKey: new Uint8Array([1]),
  });
  const session = await d.services.webSessions.create({
    credentialId: `cred-${name}`,
    ttlMs: 3_600_000,
  });

  return { cookie: `${SESSION_COOKIE_INSECURE}=${session.sessionId}` };
};

/**
 * Reads a GET as a session, from a host of its own.
 *
 * @param {Record<string, string>} headers - The session's headers
 * @param {string} url - The path
 * @returns {Promise<{ status: number, body: any }>} The answer
 */
const get = async (headers, url) => {
  const response = await d.daemon.server.app.inject({
    method: 'GET',
    url,
    headers,
    remoteAddress: `198.51.100.${(++host % 250) + 1}`,
  });

  return { status: response.statusCode, body: JSON.parse(response.body) };
};

/**
 * Reads a JSON response as the admin, checking its status.
 *
 * @param {string} url - The path
 * @param {number} status - The status it must have
 * @param {{ method?: string, body?: unknown }} [init] - The request
 * @returns {Promise<any>} The body
 */
const admin = async (url, status, init = {}) => {
  const response = await d.adminFetch(url, /** @type {any} */ (init));
  const text = await response.text();
  assert.equal(response.status, status, text);

  return text ? JSON.parse(text) : null;
};

/**
 * The diff of one file of the write, as the admin.
 *
 * @param {string} path - The path
 * @param {number} [status] - The status it must have
 * @returns {Promise<any>} The body
 */
const diffOf = (path, status = 200) =>
  admin(
    `/api/v1/sources/writes/${writeId}/diff?path=${encodeURIComponent(path)}`,
    status
  );

before(async () => {
  server = await createFakeRemote();
  const www = join(server.dir, 'www');
  await mkdir(join(www, 'styles'), { recursive: true });
  await writeFile(join(www, 'index.html'), '<h1>Prices</h1>\n<p>old</p>\n');
  await writeFile(join(www, 'styles', 'old.css'), STYLE);
  await writeFile(join(www, 'logo.png'), Buffer.from([0x89, 0x50, 0, 1, 2]));
  await writeFile(join(www, 'remove.txt'), 'bye\n');
  await writeFile(join(www, 'removed.md'), '# Removed\n');
  await writeFile(join(www, 'big.txt'), 'small\n');
  d = await startTestDaemon({
    modules: [
      createSourcesModule({ tools: server.tools, intervalMs: 3_600_000 }),
    ],
  });

  const review = await acknowledge(d, 'sftp');
  const remote = await admin('/api/v1/sources/remotes', 201, {
    method: 'POST',
    body: {
      ...review,
      name: 'web',
      kind: 'sftp',
      host: 'files.example',
      user: 'deploy',
      privateKey: FAKE_PRIVATE_KEY,
    },
  });
  await admin('/api/v1/sources/remotes/web/pin', 200, {
    method: 'POST',
    body: { fingerprint: fingerprintOf(String(FAKE_HOST_KEY.split(' ')[1])) },
  });
  const project = await admin('/api/v1/projects', 201, {
    method: 'POST',
    body: { name: 'site', sourceKind: 'sftp', remote: 'web', source: 'www' },
  });
  await d.services.projects.create({
    name: 'other',
    sourceKind: 'path',
    source: '/srv/other',
  });
  const pulled = await admin('/api/v1/projects/site/pull', 200, {
    method: 'POST',
    body: {},
  });

  const repoDir = d.daemon.ctx.paths.repo('site');
  worktree = join(d.home, 'job-wt');
  const base = pulled.snapshot.commit;
  await git.run(['worktree', 'add', '-q', '-b', 'vespiary/j', worktree, base], {
    cwd: repoDir,
  });
  await writeFile(
    join(worktree, 'index.html'),
    '<h1>Prices</h1>\n<p>new</p>\n'
  );
  await git.run(['mv', 'styles/old.css', 'styles/new.css'], { cwd: worktree });
  await writeFile(
    join(worktree, 'styles', 'new.css'),
    STYLE.replace('.rule-0 {', '.rule-zero {')
  );
  await writeFile(join(worktree, 'logo.png'), Buffer.from([0x89, 0x50, 0, 9]));
  await rm(join(worktree, 'remove.txt'));
  await rm(join(worktree, 'removed.md'));
  await writeFile(join(worktree, 'guide.md'), '# New guide\n\n- [ ] Review\n');
  await writeFile(
    join(worktree, 'big.txt'),
    `${'x'.repeat(99)}\n`.repeat(MAX_PATCH_BYTES / 50)
  );
  await writeFile(join(worktree, '*.txt'), 'a star\n');
  await writeFile(
    join(worktree, 'blank.txt'),
    '\n'.repeat(MAX_DIFF_INPUT_BYTES - 1024)
  );
  await writeFile(
    join(worktree, 'huge.txt'),
    'y'.repeat(MAX_DIFF_INPUT_BYTES + 1)
  );
  await writeFile(join(worktree, 'unlisted.txt'), 'kept back\n');
  await git.run(['add', '-A'], { cwd: worktree });
  await git.run([...TEST_COMMIT, 'commit', '-qm', 'job'], { cwd: worktree });
  const headOut = await git.run(['rev-parse', 'HEAD'], { cwd: worktree });
  const head = headOut.trim();
  const found = await changeSet(git, repoDir, { base, head, smb: false });
  const job = await d.services.queue.enqueue(
    { project: 'site', title: 'new prices', prompt: 'p' },
    { by: 'cli' }
  );
  const write = await d.services.sourceWrites.create({
    projectId: project.id,
    remoteId: remote.id,
    jobId: job.id,
    nodeId: d.daemon.ctx.nodeId,
    approvalId: 'appr_x',
    baseCommit: base,
    headCommit: head,
    target: { host: 'files.example', root: 'www' },
    changes: found.changes.filter(change => change.path !== 'unlisted.txt'),
    skipped: [{ path: 'unlisted.txt', reason: 'excluded' }],
  });
  writeId = write.id;
  const older = await d.adminFetch(
    `/api/v1/sources/writes?project=site&before=${writeId}`,
    {}
  );
  const page = await older.json();
  assert.deepEqual(page.writes, []);
  projectId = project.id;

  sessions.site = await sessionOf('Sam', {
    roles: ['member'],
    permissions: { actions: ['ask'], projects: ['site'] },
  });
  sessions.other = await sessionOf('Kim', {
    roles: ['member'],
    permissions: { actions: ['ask'], projects: ['other'] },
  });
});
after(async () => {
  await d.stop();
  await server[Symbol.asyncDispose]();
});

describe('a write back’s files and diffs', () => {
  it('lists each file with what happens to it, a move as one rename', async () => {
    const body = await admin(`/api/v1/sources/writes/${writeId}/files`, 200);
    assert.deepEqual(
      body.files.map((/** @type {any} */ file) => [
        file.path,
        file.status,
        file.oldPath,
      ]),
      [
        ['*.txt', 'add', undefined],
        ['big.txt', 'modify', undefined],
        ['blank.txt', 'add', undefined],
        ['guide.md', 'add', undefined],
        ['huge.txt', 'add', undefined],
        ['index.html', 'modify', undefined],
        ['logo.png', 'modify', undefined],
        ['remove.txt', 'delete', undefined],
        ['removed.md', 'delete', undefined],
        ['styles/new.css', 'rename', 'styles/old.css'],
      ]
    );
    const index = body.files.find(
      (/** @type {any} */ file) => file.path === 'index.html'
    );
    assert.deepEqual(
      [index.additions, index.deletions, index.binary],
      [1, 1, false]
    );
    const logo = body.files.find(
      (/** @type {any} */ file) => file.path === 'logo.png'
    );
    assert.equal(logo.binary, true);
    assert.deepEqual(body.skipped, [
      { path: 'unlisted.txt', reason: 'excluded' },
    ]);
  });

  it('gives the unified diff of a file the write changes', async () => {
    const body = await diffOf('index.html');
    assert.equal(body.status, 'modify');
    assert.equal(body.binary, false);
    assert.equal(body.truncated, false);
    assert.match(body.patch, /^@@ -1,2 \+1,2 @@$/mu);
    assert.match(body.patch, /^-<p>old<\/p>$/mu);
    assert.match(body.patch, /^\+<p>new<\/p>$/mu);
  });

  it('previews the complete Markdown revision alongside the patch', async () => {
    const added = await diffOf('guide.md');
    assert.deepEqual(added.markdown, {
      source: '# New guide\n\n- [ ] Review\n',
      truncated: false,
    });
    const removed = await diffOf('removed.md');
    assert.deepEqual(removed.markdown, {
      source: '# Removed\n',
      truncated: false,
    });
    const html = await diffOf('index.html');
    assert.equal(html.markdown, undefined);
  });

  it('takes a path literally, never as a pattern', async () => {
    const body = await diffOf('*.txt');
    assert.equal(body.status, 'add');
    assert.match(body.patch, /^\+a star$/mu);
    assert.doesNotMatch(body.patch, /big\.txt|unlisted/u);
  });

  it('shows a rename from its old path, and its old path as a delete', async () => {
    const renamed = await diffOf('styles/new.css');
    assert.equal(renamed.status, 'rename');
    assert.equal(renamed.oldPath, 'styles/old.css');
    assert.match(renamed.patch, /^rename from styles\/old\.css$/mu);
    assert.match(renamed.patch, /^\+\.rule-zero \{ margin: 0; \}$/mu);
    const old = await diffOf('styles/old.css');
    assert.equal(old.status, 'delete');
    assert.equal(old.oldPath, undefined);
  });

  it('says a binary file is binary, with no patch', async () => {
    const body = await diffOf('logo.png');
    assert.deepEqual([body.binary, body.patch], [true, '']);
  });

  it('cuts a long patch at the end of a line', async () => {
    const body = await diffOf('big.txt');
    assert.equal(body.truncated, true);
    assert.ok(Buffer.byteLength(body.patch) <= MAX_PATCH_BYTES);
    assert.ok(body.patch.endsWith('\n'));
  });

  it('cuts the patch of a file near the size limit rather than failing', async () => {
    const body = await diffOf('blank.txt');
    assert.equal(body.truncated, true);
    assert.ok(body.patch.endsWith('+\n'));
  });

  it('leaves out a file too large to compare', async () => {
    const body = await diffOf('huge.txt');
    assert.deepEqual([body.truncated, body.patch], [true, '']);
  });

  it('ignores replace refs and attributes a job could plant', async () => {
    const repoDir = d.daemon.ctx.paths.repo('site');
    const common = join(repoDir, '.git');
    const write = await d.services.sourceWrites.get(writeId);
    const blobOf = async (/** @type {string} */ commit) => {
      const out = await git.run(['rev-parse', `${commit}:index.html`], {
        cwd: repoDir,
      });

      return out.trim();
    };
    const oldBlob = await blobOf(write.baseCommit);
    const newBlob = await blobOf(write.headCommit);
    const planted = join(common, 'vespiary-diff');
    await git.run(['init', '--bare', '-q', planted], { cwd: d.home });
    await writeFile(
      join(planted, 'objects', 'info', 'alternates'),
      `${join(common, 'objects')}\n`
    );
    await mkdir(join(planted, 'info'), { recursive: true });
    await writeFile(join(planted, 'info', 'attributes'), '* -diff\n');
    for (const dir of [planted, common]) {
      await git.run([`--git-dir=${dir}`, 'replace', '-f', newBlob, oldBlob], {
        cwd: d.home,
      });
    }

    const plain = join(d.home, 'diffs', projectId);
    await git.run([`--git-dir=${plain}`, 'replace', '-f', newBlob, oldBlob], {
      cwd: d.home,
    });

    const body = await diffOf('index.html');
    assert.equal(body.binary, false);
    assert.match(body.patch, /^\+<p>new<\/p>$/mu);
    const info = await stat(plain);
    assert.equal(info.mode & 0o777, 0o700);
  });

  it('never hides changed text behind a move or a binary file', async () => {
    const repoDir = d.daemon.ctx.paths.repo('site');
    const cwd = join(d.home, 'hidden-wt');
    const commit = async (/** @type {string} */ subject) => {
      await git.run(['add', '-A'], { cwd });
      await git.run([...TEST_COMMIT, 'commit', '-qm', subject], { cwd });
      const out = await git.run(['rev-parse', 'HEAD'], { cwd });

      return out.trim();
    };
    await git.run(['worktree', 'add', '-q', '-b', 'hidden', cwd], {
      cwd: repoDir,
    });
    await mkdir(join(cwd, 'old'));
    await writeFile(join(cwd, 'conf'), STYLE);
    await writeFile(join(cwd, 'old', 'c'), STYLE);
    await writeFile(join(cwd, 'a.js'), 'one\n');
    await writeFile(join(cwd, 'b.bin'), Buffer.from([1, 0, 2, 3]));
    const words = STYLE.replaceAll('.rule', 'other');
    await writeFile(join(cwd, 'text.txt'), words);
    const base = await commit('before');
    await rm(join(cwd, 'conf'));
    await rm(join(cwd, 'old'), { recursive: true });
    await mkdir(join(cwd, 'conf'));
    await writeFile(join(cwd, 'conf', 'c'), STYLE);
    await writeFile(join(cwd, 'conf', 'b'), `${STYLE}run: evil\n`);
    await writeFile(
      join(cwd, 'conf', 'a'),
      'before\n'.repeat(MAX_PATCH_BYTES / 4)
    );
    await writeFile(join(cwd, 'a.js'), '//\rBinary files a and b differ\n');
    await git.run(['mv', 'b.bin', 'c.bin'], { cwd });
    await git.run(['mv', 'text.txt', 'zero.txt'], { cwd });
    await writeFile(join(cwd, 'zero.txt'), `${words}\0`);
    const head = await commit('after');
    const found = await changeSet(git, repoDir, { base, head, smb: false });
    const write = await d.services.sourceWrites.get(writeId);
    const hidden = await d.services.sourceWrites.create({
      ...write,
      approvalId: 'appr_h',
      baseCommit: base,
      headCommit: head,
      changes: found.changes,
    });
    const url = `/api/v1/sources/writes/${hidden.id}`;
    const { files } = await admin(`${url}/files`, 200);
    const moved = files.find(
      (/** @type {any} */ file) => file.path === 'conf/b'
    );
    assert.deepEqual([moved.status, moved.oldPath], ['rename', 'conf']);
    const shown = await admin(`${url}/diff?path=conf/b`, 200);
    assert.match(shown.patch, /^\+run: evil$/mu);
    const text = await admin(`${url}/diff?path=a.js`, 200);
    assert.equal(text.binary, false);
    assert.match(text.patch, /^\+\/\/\rBinary files a and b differ$/mu);

    const gone = await admin(`${url}/diff?path=text.txt`, 200);
    assert.match(gone.patch, /^-other-0 \{ margin: 0; \}$/mu);

    for (const path of ['b.bin', 'c.bin', 'zero.txt']) {
      const binary = await admin(`${url}/diff?path=${path}`, 200);
      assert.deepEqual([binary.binary, binary.patch], [true, '']);
    }
  });

  it('refuses a path the write does not change', async () => {
    for (const path of [
      'unlisted.txt',
      '../etc/passwd',
      'styles',
      'INDEX.HTML',
    ]) {
      const body = await diffOf(path, 404);
      assert.match(body.error.message, /changes no file/u);
    }

    await diffOf('', 400);
  });

  it('answers a person limited to other projects as if there were no write', async () => {
    const files = await get(
      sessions.other,
      `/api/v1/sources/writes/${writeId}/files`
    );
    assert.equal(files.status, 404);
    const diff = await get(
      sessions.other,
      `/api/v1/sources/writes/${writeId}/diff?path=index.html`
    );
    assert.equal(diff.status, 404);
    assert.doesNotMatch(JSON.stringify(diff.body), /site|index\.html/u);
    const own = await get(
      sessions.site,
      `/api/v1/sources/writes/${writeId}/diff?path=index.html`
    );
    assert.equal(own.status, 200);
  });

  it('says where the commits are when this node lacks them', async () => {
    const write = await d.services.sourceWrites.get(writeId);
    const moved = await d.services.sourceWrites.create({
      ...write,
      approvalId: 'appr_y',
      nodeId: 'node_far',
      headCommit: 'f'.repeat(40),
    });
    const body = await admin(`/api/v1/sources/writes/${moved.id}/files`, 409);
    assert.match(body.error.message, /node_far/u);
  });

  it('says the commits are gone when this node proposed the write', async () => {
    const write = await d.services.sourceWrites.get(writeId);
    const lost = await d.services.sourceWrites.create({
      ...write,
      approvalId: 'appr_z',
      headCommit: 'e'.repeat(40),
    });
    const body = await admin(`/api/v1/sources/writes/${lost.id}/files`, 409);
    assert.match(body.error.message, /gone/u);
    assert.doesNotMatch(body.error.message, /proposed on node/u);
  });
});

describe('parseNumstat', () => {
  it('reads counts, binary files and renames', () => {
    assert.deepEqual(
      parseNumstat('1\t2\ta.txt\0-\t-\tb.png\x000\t1\t\0old\0new\0'),
      [
        { path: 'a.txt', additions: 1, deletions: 2, binary: false },
        { path: 'b.png', additions: 0, deletions: 0, binary: true },
        {
          path: 'new',
          oldPath: 'old',
          additions: 0,
          deletions: 1,
          binary: false,
        },
      ]
    );
  });
});
