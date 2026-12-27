import assert from 'node:assert/strict';
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, mock } from 'node:test';
import { Worker } from 'node:worker_threads';

import { runCommand } from '#core/process.mjs';
import { createSourceRepo, git } from '#test/executor.mjs';

import { git as run } from '../git.mjs';

/** @import { TestContext } from 'node:test' */

// The resolver asks the formatter between its read and its write.
let meanwhile = async () => {};
mock.module('oxfmt', {
  namedExports: {
    /** @param {string} _path - File
     * @param {string} code - One side of the conflict
     * @returns {Promise<{ code: string; errors: never[]; }>}
     */
    format: async (_path, code) => {
      const change = meanwhile;
      meanwhile = async () => {};
      await change();
      return { code, errors: [] };
    },
  },
});
const { resolveHunks, rewrite } = await import('../conflict-hunks.mjs');
const { replay } = await import('../replay.mjs');

const PRIVATE = 'export const own = "only the daemon";\n';
const CONFLICT = [
  '<<<<<<< ours',
  '- a',
  '||||||| base',
  '=======',
  '- b',
  '>>>>>>> theirs',
  '',
].join('\n');
const links = {
  skip: process.platform === 'win32' && 'links and FIFOs need privileges',
};
const folders = {
  skip:
    process.platform !== 'linux' && 'only Linux reaches files by descriptor',
};

/** A checkout, and next to it a folder that only the daemon may change.
 * @param {TestContext} t - Cleanup
 * @returns {Promise<{ root: string; outside: string; file: string; secret: string; }>}
 */
async function places(t) {
  const home = await mkdtemp(join(tmpdir(), 'vsp-checkout-'));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 3 }));
  const root = join(home, 'checkout');
  const outside = join(home, 'outside');
  await mkdir(join(root, 'docs'), { recursive: true });
  await mkdir(outside);
  const file = join(root, 'docs', 'list.md');
  const secret = join(outside, 'list.md');
  await writeFile(file, CONFLICT);
  await writeFile(secret, PRIVATE, { mode: 0o600 });
  return { root, outside, file, secret };
}

/** @param {string} root - Checkout
 * @param {string[]} [seen] - What the resolver was given
 * @returns {Promise<void>}
 */
const resolve = (root, seen = []) =>
  rewrite(root, 'docs/list.md', text => {
    seen.push(text);
    return resolveHunks(text, 'docs/list.md', [], []);
  });

/** Keeps replacing a file or its folder with a link, like a job that runs next
 * to the daemon.
 * @param {'file'|'folder'} kind - What to replace
 * @param {{root:string,outside:string}} paths - Checkout and private folder
 * @returns {Worker}
 */
const replaceForever = (kind, { root, outside }) =>
  new Worker(
    `const fs = require('node:fs');
    const { join } = require('node:path');
    const { kind, root, outside, text } = require('node:worker_threads').workerData;
    const folder = join(root, 'docs');
    const file = join(folder, 'list.md');
    const spare = join(root, 'spare');
    const cell = new Int32Array(new SharedArrayBuffer(4));
    const pause = () => Atomics.wait(cell, 0, 0, Math.random());
    for (;;) {
      if (kind === 'file') {
        fs.symlinkSync(join(outside, 'list.md'), spare);
        fs.renameSync(spare, file);
        pause();
        fs.writeFileSync(spare, text);
        fs.renameSync(spare, file);
      } else {
        fs.writeFileSync(file, text);
        fs.renameSync(folder, spare);
        fs.symlinkSync(outside, folder);
        pause();
        fs.unlinkSync(folder);
        fs.renameSync(spare, folder);
      }
      pause();
    }`,
    { eval: true, workerData: { kind, root, outside, text: CONFLICT } }
  );

for (const kind of /** @type {const} */ (['file', 'folder'])) {
  it(
    `stays in the checkout while another process replaces the ${kind}`,
    kind === 'file' ? links : folders,
    async t => {
      const paths = await places(t);
      const agent = replaceForever(kind, paths);
      /** @type {string[]} */
      const seen = [];
      let resolved = 0;
      try {
        for (let round = 0; round < 300; round++) {
          try {
            await resolve(paths.root, seen);
            resolved++;
          } catch {
            // Losing the race is allowed.
          }
        }
      } finally {
        await agent.terminate();
      }
      assert.ok(resolved > 0);
      assert.ok(!seen.includes(PRIVATE));
      const own = await readFile(paths.secret, 'utf8');
      assert.equal(own, PRIVATE);
      const names = await readdir(paths.outside);
      assert.deepEqual(names, ['list.md']);
    }
  );

  it(
    `keeps a replay in the checkout when the ${kind} is replaced meanwhile`,
    kind === 'file' ? links : folders,
    async t => {
      const { outside } = await places(t);
      const secret = join(outside, 'change.mjs');
      await writeFile(secret, PRIVATE);
      const root = await createSourceRepo();
      t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
      const folder = join(root, 'src');
      const file = join(folder, 'change.mjs');
      await mkdir(folder);
      /**
       * @param {string} name - Exported name
       * @returns {Promise<string>}
       */
      const edit = async name => {
        await writeFile(file, `export const ${name} = 1;\n`);
        git(root, ['add', '.']);
        git(root, ['commit', '-qm', name]);
        return git(root, ['rev-parse', 'HEAD']);
      };
      const reviewedBase = await edit('original');
      git(root, ['switch', '-qc', 'topic']);
      const mergeHead = await edit('incoming');
      git(root, ['switch', '-q', 'main']);
      const baseCommit = await edit('target');
      meanwhile = async () => {
        await symlink(kind === 'file' ? secret : outside, join(root, 'link'));
        await rename(kind === 'file' ? file : folder, join(root, 'as-it-was'));
        await rename(join(root, 'link'), kind === 'file' ? file : folder);
      };
      const answer = 'export const target = 1, incoming = 1;\n';
      let error = null;
      try {
        await replay(
          /** @type {any} */ ({ run }),
          /** @type {any} */ ({
            workspace: { root, baseCommit },
            job: { metadata: { reviewedBase, mergeHead, answers: [answer] } },
            gitUser: { name: 'Queue', email: 'queue@example.org' },
          }),
          { cwd: root, env: { PATH: process.env.PATH ?? '', HOME: root } }
        );
      } catch (thrown) {
        error = thrown;
      }
      const own = await readFile(secret, 'utf8');
      assert.equal(own, PRIVATE);
      if (kind === 'file') {
        assert.equal(error, null);
        const landed = git(root, ['show', 'HEAD:src/change.mjs']);
        assert.equal(landed, answer.trim());
      } else {
        // Git refuses to stage a file behind a link.
        assert.match(String(error), /beyond a symbolic link/);
      }
    }
  );
}

it('refuses anything but a file of the checkout itself', links, async t => {
  const { root, outside, file, secret } = await places(t);
  /** @type {Record<string, () => Promise<unknown>>} */
  const planted = {
    'a link': () => symlink(secret, file),
    'a second name of another file': () => link(secret, file),
    'a FIFO': () => runCommand('mkfifo', [file], { env: process.env }),
    'a folder': () => mkdir(file),
    'a large file': () => writeFile(file, 'x'.repeat(2000001)),
  };
  for (const [name, plant] of Object.entries(planted)) {
    await rm(file, { recursive: true });
    await plant();
    await assert.rejects(resolve(root), { code: 'E_CONFLICT' }, name);
  }
  await rm(join(root, 'docs'), { recursive: true });
  await symlink(outside, join(root, 'docs'));
  await assert.rejects(resolve(root), /Unsafe conflict file/);
  const own = await readFile(secret, 'utf8');
  assert.equal(own, PRIVATE);
});

it('keeps the mode, line endings and byte order mark of a resolved file', async t => {
  const { root, file } = await places(t);
  const windows = `\uFEFF# List\r\n${CONFLICT.replaceAll('\n', '\r\n')}## last`;
  for (const mode of [0o644, 0o664, 0o775, 0o600]) {
    await writeFile(file, windows);
    await chmod(file, mode);
    await resolve(root);
    const bytes = await readFile(file);
    assert.deepEqual(
      bytes,
      Buffer.from('\uFEFF# List\r\n- a\r\n- b\r\n## last')
    );
    const info = await stat(file);
    if (process.platform !== 'win32') {
      assert.equal(info.mode & 0o7777, mode);
    }
  }
  const names = await readdir(join(root, 'docs'));
  assert.deepEqual(names, ['list.md']);
});

it('never passes setuid on to the new file', links, async t => {
  const { root, file } = await places(t);
  await chmod(file, 0o4755);
  await resolve(root);
  const info = await stat(file);
  assert.equal(info.mode & 0o7777, 0o755);
});
