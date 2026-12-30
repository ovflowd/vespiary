import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { it } from 'node:test';

import { pathExists } from '#core/file-entry.mjs';
import { serveGit } from '#executor/__tests__/fixtures/git-login-host.mjs';
import { jailHome, jailJob } from '#executor/__tests__/fixtures/jail-home.mjs';
import { gitConfigEnv } from '#executor/git.mjs';
import { git } from '#test/executor.mjs';

/** @import {AddressInfo} from 'node:net' */
/** @import { FinalizeInput } from '#executor/types.d.ts' */

const installed = await pathExists('/usr/bin/git-lfs');
const skip = !installed && 'needs Git LFS in /usr/bin';

/** What `git lfs install` writes for the daemon's user. */
const FILTER =
  '[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n\tprocess = git-lfs filter-process\n\trequired = true\n';

const LOGIN = gitConfigEnv([
  [
    'http.extraHeader',
    `Authorization: Basic ${Buffer.from('demo:secret').toString('base64')}`,
  ],
]);

/**
 * Commits a file of Git LFS to the project's repository.
 *
 * @param {string} root - The repository
 * @param {Map<string, Buffer>} files - The host's files
 * @param {string} name - The file
 * @returns {Promise<string>}
 */
const commitFile = async (root, files, name) => {
  const content = Buffer.from(`${name} `.repeat(1000));
  const oid = createHash('sha256').update(content).digest('hex');
  files.set(oid, content);
  await writeFile(
    join(root, name),
    `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${content.length}\n`
  );
  await writeFile(
    join(root, '.gitattributes'),
    '*.bin filter=lfs diff=lfs merge=lfs -text\n'
  );
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', name]);
  return String(content);
};

it('fills checkouts with the files of Git LFS', { skip }, async t => {
  const h = await jailHome(t);
  if (!h) {
    return;
  }
  await writeFile(join(h.home, '.gitconfig'), FILTER);
  const files = new Map();
  const first = await commitFile(h.root, files, 'a.bin');
  h.project.source = await serveGit(t, h.root, files);

  const umask = process.umask(0o077);
  t.after(() => process.umask(umask));
  const work = await h.prepare('j_first', {}, LOGIN);
  const store = await stat(join(String(work.commonDir), 'lfs'));
  assert.equal(store.mode & 0o7777, 0o2770, 'jobs keep their files there too');
  const a = await readFile(join(work.root, 'a.bin'), 'utf8');
  assert.equal(a, first);

  // A job changes one, and its review gets what it wrote.
  await writeFile(join(work.root, 'a.bin'), 'new content');
  const done = await h.manager.finalize(
    /** @type {FinalizeInput} */ (
      /** @type {unknown} */ ({
        workspace: work,
        job: jailJob('j_first'),
        gitUser: { name: 'Vespiary', email: 'v@example.com' },
        signing: null,
        push: false,
      })
    )
  );
  assert.equal(done.error, null);
  const stored = git(h.paths.repo('demo'), ['show', `${done.commit}:a.bin`]);
  assert.match(stored, /^version https:\/\/git-lfs/);
  const review = await h.prepare(
    'j_review',
    {
      kind: 'review',
      mode: 'ro',
      parentId: 'j_first',
      metadata: {
        reviewCommit: done.commit,
        reviewBase: git(h.root, ['rev-parse', 'main']),
      },
    },
    LOGIN
  );
  // With an agent user the review keeps the pointer: the jobs can write the
  // LFS store, so nothing in it is vouched for.
  const reviewed = await readFile(join(review.root, 'a.bin'), 'utf8');
  assert.equal(reviewed.trim(), stored.trim());

  const second = await commitFile(h.root, files, 'b.bin');
  const next = await h.prepare('j_second', {}, LOGIN);
  const b = await readFile(join(next.root, 'b.bin'), 'utf8');
  assert.equal(b, second);
});

it(
  'asks a host with an SSH address for the login of Git LFS',
  { skip },
  async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    await writeFile(join(h.home, '.gitconfig'), FILTER);
    const files = new Map();
    const content = await commitFile(h.root, files, 'a.bin');
    const web = await serveGit(t, h.root, files);
    const answer = JSON.stringify({
      href: `${web}/info/lfs`,
      header: {
        Authorization: `Basic ${Buffer.from('demo:secret').toString('base64')}`,
      },
    });
    const bin = join(h.home, 'bin');
    await mkdir(bin);
    await writeFile(
      join(bin, 'ssh'),
      `#!/bin/sh
for command; do :; done
case "$command" in
  git-lfs-authenticate*) echo '${answer}' ;;
  *) exec sh -c "$command" ;;
esac
`,
      { mode: 0o700 }
    );
    h.deps.env.PATH = `${bin}:${h.deps.env.PATH}`;
    h.project.source = `git@host.test:${h.root}`;
    const work = await h.prepare('j_work', {}, {});
    const a = await readFile(join(work.root, 'a.bin'), 'utf8');
    assert.equal(a, content);
  }
);

it(
  'takes the files of a remote that is a folder from there',
  { skip },
  async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    await writeFile(join(h.home, '.gitconfig'), FILTER);
    const files = new Map();
    const content = await commitFile(h.root, files, 'a.bin');
    for (const [oid, file] of files) {
      const dir = join(
        h.root,
        '.git/lfs/objects',
        oid.slice(0, 2),
        oid.slice(2, 4)
      );
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, oid), file);
    }
    const work = await h.prepare('j_work');
    const a = await readFile(join(work.root, 'a.bin'), 'utf8');
    assert.equal(a, content);
  }
);

it(
  'keeps the pointers of a project that names another address',
  { skip },
  async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    await writeFile(join(h.home, '.gitconfig'), FILTER);
    let asked = 0;
    const other = createServer(socket => {
      asked += 1;
      socket.destroy();
    });
    await new Promise(resolve => {
      other.listen(0, '127.0.0.1', () => resolve(undefined));
    });
    t.after(() => other.close());
    const { port } = /** @type {AddressInfo} */ (other.address());
    await writeFile(
      join(h.root, '.lfsconfig'),
      `[lfs]\n\turl = http://127.0.0.1:${port}/lfs\n`
    );
    await commitFile(h.root, new Map(), 'a.bin');
    const work = await h.prepare('j_work');
    const a = await readFile(join(work.root, 'a.bin'), 'utf8');
    assert.match(a, /^version https:\/\/git-lfs/);
    assert.equal(asked, 0);
  }
);

it('needs the files only where the daemon has Git LFS', { skip }, async t => {
  const h = await jailHome(t);
  if (!h) {
    return;
  }
  h.deps.env.GIT_CONFIG_NOSYSTEM = '1';
  await commitFile(h.root, new Map(), 'a.bin');
  const work = await h.prepare('j_work');
  const a = await readFile(join(work.root, 'a.bin'), 'utf8');
  assert.match(a, /^version https:\/\/git-lfs/);
  await writeFile(join(h.home, '.gitconfig'), FILTER);
  await assert.rejects(
    h.prepare('j_next'),
    /git lfs failed: .*missing object/s
  );
});
