import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtempDisposable,
  readFile,
  readdir,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createManualClock } from '#test/clock.mjs';

import { FILE_LIMITS } from '../constants.mjs';
import { createFileShare } from '../share.mjs';

/** @import { FileShare, FilesConfig } from '../types.d.ts' */

const isWindows = process.platform === 'win32';

/**
 * The sha256 of a buffer.
 *
 * @param {Buffer | string} data - The bytes
 * @returns {string} The hex digest
 */
const sha = data => createHash('sha256').update(data).digest('hex');

/**
 * Asserts that a call fails with an error code.
 *
 * @param {Promise<unknown>} promise - The call
 * @param {string} code - The code
 * @returns {Promise<void>}
 */
const rejectsWith = (promise, code) =>
  assert.rejects(promise, (/** @type {any} */ error) => error.code === code);

/**
 * Makes a link, or reports that this system may not (Windows without the
 * privilege). Folders become junctions on Windows, as users make them.
 *
 * @param {string} target - What it points to
 * @param {string} path - The link
 * @param {'file' | 'dir'} kind - What the target is
 * @returns {Promise<boolean>} Whether the link exists
 */
const link = async (target, path, kind) => {
  try {
    await symlink(
      target,
      path,
      kind === 'dir' && isWindows ? 'junction' : kind
    );

    return true;
  } catch {
    return false;
  }
};

/**
 * A node's folders in a temp dir: a fake home with an outbox, an inbox, a
 * read root, Vespiary's home, and a secret outside every root.
 *
 * @param {{ limits?: Partial<FilesConfig['limits']>, enabled?: boolean, extraRoots?: FilesConfig['roots'] }}
 * [options] - Limits, whether `files` is on and more roots
 * @returns {Promise<any>} The share and its paths, disposable
 */
const setup = async (options = {}) => {
  const dir = await mkdtempDisposable(join(tmpdir(), 'vsp-files-'));
  const home = join(dir.path, 'home');
  const outbox = join(home, 'Outbox');
  const inbox = join(home, 'Inbox');
  const docs = join(home, 'Docs');
  const vespiary = join(home, '.vespiary');
  const outside = join(dir.path, 'outside');

  for (const folder of [outbox, inbox, docs, vespiary, outside]) {
    await mkdir(folder, { recursive: true });
  }

  await writeFile(join(outbox, 'hello.txt'), 'hello world');
  await writeFile(join(outbox, 'server.pem'), 'secret key');
  await mkdir(join(outbox, '.ssh'));
  await writeFile(join(outbox, '.ssh', 'id_ed25519'), 'secret');
  await mkdir(join(outbox, 'sub', 'deeper'), { recursive: true });
  await writeFile(join(outbox, 'sub', 'a.txt'), 'a');
  await writeFile(join(outbox, 'sub', 'deeper', 'b.txt'), 'bb');
  await writeFile(join(docs, 'notes.md'), '# notes');
  await writeFile(join(outside, 'secret.txt'), 'outside');
  await writeFile(join(vespiary, 'master.key'), 'key');

  const state = { enabled: options.enabled ?? true };
  const clock = createManualClock(Date.now());
  /** @type {FilesConfig} */
  const config = {
    roots: [
      { name: 'outbox', path: '~/Outbox', mode: 'outbox' },
      { name: 'inbox', path: inbox, mode: 'inbox' },
      { name: 'docs', path: docs, mode: 'read', maxFileBytes: 4 },
      { name: 'gone', path: join(home, 'Missing'), mode: 'read' },
      { name: 'everything', path: home, mode: 'read' },
      { name: 'keys', path: join(outbox, '.ssh'), mode: 'read' },
      ...(options.extraRoots ?? []),
    ],
    deny: ['*.private'],
    limits: { ...FILE_LIMITS, ...options.limits },
  };
  const auditFile = join(vespiary, 'logs', 'files-audit.jsonl');
  /** @type {FileShare} */
  const share = createFileShare({
    config,
    home,
    stagingDir: join(vespiary, 'files', 'staging', 'drops'),
    auditFile,
    protectedPaths: [vespiary],
    clock,
    enabled: async () => state.enabled,
  });

  return {
    share,
    state,
    clock,
    home,
    outbox,
    inbox,
    docs,
    outside,
    vespiary,
    auditFile,
    [Symbol.asyncDispose]: () => dir.remove(),
  };
};

/**
 * Drops bytes into the inbox through the share, as the primary would.
 *
 * @param {FileShare} share - The share
 * @param {{ name: string, data: Buffer, upload?: string, chunk?: number }}
 * drop - The name, the bytes, the drop id and the chunk size
 * @returns {Promise<any>} The commit's answer
 */
const drop = async (
  share,
  { name, data, upload = 'upload-0001', chunk = 4 }
) => {
  for (let offset = 0; offset < data.length || offset === 0; offset += chunk) {
    await share['files.write']({
      root: 'inbox',
      upload,
      offset,
      size: data.length,
      data: data.subarray(offset, offset + chunk).toString('base64'),
    });

    if (data.length === 0) {
      break;
    }
  }

  return share['files.commit']({
    root: 'inbox',
    upload,
    name,
    size: data.length,
    sha256: sha(data),
  });
};

describe('file share manifest', () => {
  it('lists roots with their modes and problems, never their paths', async () => {
    await using node = await setup();
    const manifest = await node.share['files.roots']({});
    const byName = Object.fromEntries(
      manifest.roots.map((/** @type {any} */ root) => [root.name, root])
    );

    assert.equal(manifest.enabled, true);
    assert.equal(manifest.platform, process.platform);
    assert.equal(byName.outbox.problem, null);
    assert.equal(byName.outbox.mode, 'outbox');
    assert.equal(byName.docs.maxFileBytes, 4);
    assert.match(byName.gone.problem, /does not exist/);
    assert.match(byName.everything.problem, /home folder/);
    assert.match(byName.keys.problem, /deny pattern/);
    assert.ok(!JSON.stringify(manifest).includes(node.home));
  });

  it('refuses a root holding Vespiary own files', async () => {
    await using node = await setup({
      extraRoots: [{ name: 'own', path: '~/.vespiary', mode: 'read' }],
    });
    const manifest = await node.share['files.roots']({});
    const own = manifest.roots.find((/** @type {any} */ r) => r.name === 'own');

    assert.match(own.problem, /own files/);
    await rejectsWith(node.share['files.ls']({ root: 'own' }), 'E_CONFLICT');
  });

  it('serves nothing while file sharing is off, and says so', async () => {
    await using node = await setup({ enabled: false });
    const manifest = await node.share['files.roots']({});

    assert.equal(manifest.enabled, false);
    await rejectsWith(
      node.share['files.ls']({ root: 'outbox' }),
      'E_FORBIDDEN'
    );
  });
});

describe('file share reads', () => {
  it('lists a folder, hiding denied entries, to a depth', async () => {
    await using node = await setup();
    const top = await node.share['files.ls']({ root: 'outbox' });

    assert.deepEqual(
      top.entries.map((/** @type {any} */ e) => [e.path, e.type]),
      [
        ['hello.txt', 'file'],
        ['sub', 'dir'],
      ]
    );
    assert.equal(top.truncated, false);

    const deep = await node.share['files.ls']({ root: 'outbox', depth: 3 });

    assert.deepEqual(
      deep.entries.map((/** @type {any} */ e) => e.path),
      ['hello.txt', 'sub', 'sub/a.txt', 'sub/deeper', 'sub/deeper/b.txt']
    );

    const sub = await node.share['files.ls']({ root: 'outbox', path: 'sub' });

    assert.equal(sub.path, 'sub');
    await rejectsWith(
      node.share['files.ls']({ root: 'outbox', path: 'hello.txt' }),
      'E_INVALID'
    );
  });

  it('cuts a long listing at 500 entries', async () => {
    await using node = await setup();
    const many = join(node.outbox, 'many');

    await mkdir(many);

    for (let i = 0; i < 510; i += 1) {
      await writeFile(join(many, `f${String(i).padStart(3, '0')}`), '');
    }

    const listing = await node.share['files.ls']({
      root: 'outbox',
      path: 'many',
    });

    assert.equal(listing.entries.length, 500);
    assert.equal(listing.truncated, true);
  });

  it('stats a file with its sha256', async () => {
    await using node = await setup();
    const info = await node.share['files.stat']({
      root: 'outbox',
      path: 'hello.txt',
      hash: true,
    });

    assert.equal(info.type, 'file');
    assert.equal(info.size, 11);
    assert.equal(info.mode, 'outbox');
    assert.equal(info.sha256, sha('hello world'));

    const plain = await node.share['files.stat']({
      root: 'outbox',
      path: 'sub',
    });

    assert.equal(plain.type, 'dir');
    assert.equal(plain.sha256, null);
  });

  it('reads a file in chunks to its end', async () => {
    await using node = await setup();
    const first = await node.share['files.read']({
      root: 'outbox',
      path: 'hello.txt',
      offset: 0,
      length: 6,
    });
    const rest = await node.share['files.read']({
      root: 'outbox',
      path: 'hello.txt',
      offset: 6,
    });

    assert.equal(Buffer.from(first.data, 'base64').toString(), 'hello ');
    assert.equal(first.eof, false);
    assert.equal(Buffer.from(rest.data, 'base64').toString(), 'world');
    assert.equal(rest.eof, true);
    assert.equal(rest.size, 11);
  });

  it('refuses what the path guard or the modes refuse', async () => {
    await using node = await setup();
    const read = (/** @type {string} */ root, /** @type {string} */ path) =>
      node.share['files.read']({ root, path, offset: 0 });

    await rejectsWith(read('outbox', '../Docs/notes.md'), 'E_INVALID');
    await rejectsWith(read('outbox', '/etc/passwd'), 'E_INVALID');
    await rejectsWith(read('outbox', 'server.pem'), 'E_FORBIDDEN');
    await rejectsWith(read('outbox', '.ssh/id_ed25519'), 'E_FORBIDDEN');
    await rejectsWith(read('outbox', 'missing.txt'), 'E_NOT_FOUND');
    await rejectsWith(read('outbox', 'sub'), 'E_FORBIDDEN');
    await rejectsWith(read('inbox', 'x.txt'), 'E_FORBIDDEN');
    await rejectsWith(read('nope', 'x.txt'), 'E_NOT_FOUND');
    await rejectsWith(read('docs', 'notes.md'), 'E_CONFLICT');
  });

  it('follows links only within the root', async t => {
    await using node = await setup();
    const out = await link(node.outside, join(node.outbox, 'escape'), 'dir');
    const file = await link(
      join(node.outside, 'secret.txt'),
      join(node.outbox, 'secret.txt'),
      'file'
    );
    const inside = await link(
      join(node.outbox, 'hello.txt'),
      join(node.outbox, 'alias.txt'),
      'file'
    );
    const denied = await link(
      join(node.outbox, 'server.pem'),
      join(node.outbox, 'cert.txt'),
      'file'
    );
    const own = await link(node.vespiary, join(node.outbox, 'own'), 'dir');

    if (!out || !file || !inside || !denied || !own) {
      t.skip('this system cannot create links');

      return;
    }

    const read = (/** @type {string} */ path) =>
      node.share['files.read']({ root: 'outbox', path, offset: 0 });

    await rejectsWith(read('escape/secret.txt'), 'E_FORBIDDEN');
    await rejectsWith(read('secret.txt'), 'E_FORBIDDEN');
    await rejectsWith(read('cert.txt'), 'E_FORBIDDEN');
    await read('alias.txt');

    const listing = await node.share['files.ls']({ root: 'outbox', depth: 3 });
    const types = Object.fromEntries(
      listing.entries.map((/** @type {any} */ e) => [e.path, e.type])
    );

    assert.equal(types.escape, 'link');
    assert.equal(types['escape/secret.txt'], undefined);
  });

  it('stops at the daily budget and starts again the next day', async () => {
    await using node = await setup({ limits: { maxBytesPerDay: 15 } });
    const read = () =>
      node.share['files.read']({
        root: 'outbox',
        path: 'hello.txt',
        offset: 0,
      });

    await read();
    await rejectsWith(read(), 'E_CONFLICT');

    const manifest = await node.share['files.roots']({});

    assert.equal(manifest.usedToday, 11);

    node.clock.advance(24 * 60 * 60 * 1000);
    await read();
  });

  it('keeps its own audit log', async () => {
    await using node = await setup();

    await node.share['files.ls']({ root: 'outbox' });
    await rejectsWith(
      node.share['files.read']({
        root: 'outbox',
        path: 'server.pem',
        offset: 0,
      }),
      'E_FORBIDDEN'
    );

    const log = await readFile(node.auditFile, 'utf8');
    const lines = log
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));

    assert.deepEqual(
      lines.map(line => [line.op, line.result]),
      [
        ['ls', 'ok'],
        ['read', 'E_FORBIDDEN'],
      ]
    );
  });
});

describe('file share drops', () => {
  it('lands a drop as a new file and numbers clashes', async () => {
    await using node = await setup();
    const data = Buffer.from('a report of some length');
    const first = await drop(node.share, { name: 'report.pdf', data });
    const second = await drop(node.share, {
      name: 'report.pdf',
      data,
      upload: 'upload-0002',
    });

    assert.equal(first.name, 'report.pdf');
    assert.equal(second.name, 'report (1).pdf');
    assert.equal(first.sha256, sha(data));
    const copy = await readFile(join(node.inbox, 'report (1).pdf'), 'utf8');

    assert.equal(copy, data.toString());

    const got1 = await readdir(
      join(node.vespiary, 'files', 'staging', 'drops')
    );

    assert.deepEqual(got1, []);
  });

  it('answers a resent commit with the first result', async () => {
    await using node = await setup();
    const data = Buffer.from('once');
    const landed = await drop(node.share, { name: 'once.txt', data });
    const again = await node.share['files.commit']({
      root: 'inbox',
      upload: 'upload-0001',
      name: 'once.txt',
      size: data.length,
      sha256: sha(data),
    });

    assert.deepEqual(again, landed);
    const got2 = await readdir(node.inbox);

    assert.deepEqual(got2, ['once.txt']);
  });

  it('marks drops as foreign where the platform can', async t => {
    if (!isWindows) {
      t.skip('Mark of the Web is a Windows feature');

      return;
    }

    await using node = await setup();
    const landed = await drop(node.share, {
      name: 'm.txt',
      data: Buffer.from('x'),
    });

    assert.equal(landed.marked, true);
    const got3 = await readFile(
      join(node.inbox, 'm.txt:Zone.Identifier'),
      'utf8'
    );

    assert.match(got3, /ZoneId=3/);
  });

  it('lands an empty file', async () => {
    await using node = await setup();
    const landed = await drop(node.share, {
      name: 'empty.txt',
      data: Buffer.alloc(0),
    });

    assert.equal(landed.size, 0);
  });

  it('refuses executables, paths and denied names', async () => {
    await using node = await setup();
    const data = Buffer.from('x');

    await rejectsWith(
      drop(node.share, { name: 'setup.exe', data }),
      'E_FORBIDDEN'
    );
    await rejectsWith(
      drop(node.share, { name: 'run.SH', data }),
      'E_FORBIDDEN'
    );
    await rejectsWith(
      drop(node.share, { name: 'a.private', data }),
      'E_FORBIDDEN'
    );
    await rejectsWith(
      drop(node.share, { name: '../x.txt', data }),
      'E_INVALID'
    );
    const got4 = await readdir(node.inbox);

    assert.deepEqual(got4, []);
  });

  it('checks size, order, hash and quota', async () => {
    await using node = await setup({
      limits: { inboxQuotaBytes: 10, maxFileBytes: 8 },
    });
    const write = (/** @type {Record<string, unknown>} */ params) =>
      node.share['files.write']({
        root: 'inbox',
        upload: 'upload-0003',
        offset: 0,
        size: 4,
        data: Buffer.from('abcd').toString('base64'),
        ...params,
      });

    await rejectsWith(write({ size: 9 }), 'E_CONFLICT');
    await rejectsWith(write({ size: 2 }), 'E_INVALID');
    await rejectsWith(
      write({ offset: 2, data: Buffer.from('cd').toString('base64') }),
      'E_CONFLICT'
    );
    await rejectsWith(write({ root: 'outbox' }), 'E_FORBIDDEN');

    await write({});
    // The same chunk again changes nothing.
    await write({});

    const commit = (/** @type {Record<string, unknown>} */ params) =>
      node.share['files.commit']({
        root: 'inbox',
        upload: 'upload-0003',
        name: 'abcd.txt',
        size: 4,
        sha256: sha('abcd'),
        ...params,
      });

    await rejectsWith(commit({ size: 5 }), 'E_CONFLICT');
    await rejectsWith(commit({ sha256: sha('nope') }), 'E_CONFLICT');
    const got5 = await readdir(node.inbox);

    assert.deepEqual(got5, []);

    await drop(node.share, { name: 'one.txt', data: Buffer.from('12345678') });
    await rejectsWith(
      drop(node.share, {
        name: 'two.txt',
        data: Buffer.from('123'),
        upload: 'upload-0004',
      }),
      'E_CONFLICT'
    );
  });

  it(
    'never writes through a symlink in staging or the inbox',
    {
      skip: isWindows && 'symlinks need privileges on Windows',
    },
    async () => {
      await using node = await setup();
      const staging = join(node.vespiary, 'files', 'staging', 'drops');
      const secret = join(node.outside, 'secret.txt');
      const data = Buffer.from('planted');

      await mkdir(staging, { recursive: true });
      await symlink(secret, join(staging, 'upload-0005.part'));
      await rejectsWith(
        drop(node.share, { name: 'p.txt', data, upload: 'upload-0005' }),
        'E_CONFLICT'
      );
      await symlink(secret, join(node.inbox, 'link.txt'));
      const landed = await drop(node.share, {
        name: 'link.txt',
        data,
        upload: 'upload-0006',
      });
      const after = await readFile(secret, 'utf8');

      assert.equal(after, 'outside');
      assert.equal(landed.name, 'link (1).txt');
    }
  );

  it('removes parts left for a day', async () => {
    await using node = await setup();
    const staging = join(node.vespiary, 'files', 'staging', 'drops');
    const old = join(staging, 'stale-0001.part');

    await mkdir(staging, { recursive: true });
    await writeFile(old, 'old');

    const past = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);

    await utimes(old, past, past);
    await drop(node.share, { name: 'new.txt', data: Buffer.from('new') });
    const got6 = await readdir(staging);

    assert.deepEqual(got6, []);
  });
});
