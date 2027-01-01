import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, {
  mkdir,
  readFile,
  readdir,
  rename,
  stat as statFile,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createManualClock } from '#test/clock.mjs';
import { tempDirectory } from '#test/temp.mjs';

import {
  ALLOWED_FETCH_MS,
  COMMIT_MEMORY_MS,
  FILE_LIMITS,
  HOLD_MS,
  MAX_FETCH_HOLDS,
} from '../constants.mjs';
import { supportsAnchoredWalk } from '../directory.mjs';
import { requireAllowedFetch } from '../held.mjs';
import { FILE_OP_RESULTS } from '../protocol.mjs';
import { createFileHolds, createFileShare, shareState } from '../share.mjs';

/** @import { FileHolds, FileShare, FilesConfig } from '../types.d.ts' */

const supported = supportsAnchoredWalk();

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
 * A node's folders in a temp dir: a fake home with an outbox, an inbox, a
 * read root, Vespiary's home, and a secret outside every root.
 *
 * @param {{ limits?: Partial<FilesConfig['limits']>, enabled?: boolean, extraRoots?: FilesConfig['roots'], confirm?: FilesConfig['confirm'] }}
 * [options] - Limits, whether `files` is on, more roots and what the
 * person on the node confirms (nothing unless asked)
 * @returns {Promise<any>} The share and its paths, disposable
 */
const setup = async (options = {}) => {
  const dir = await tempDirectory('vsp-files-');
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
    confirm: options.confirm ?? { drops: false, fetches: false },
  };
  const auditFile = join(vespiary, 'logs', 'files-audit.jsonl');
  const shareOptions = {
    config,
    home,
    stagingDir: join(vespiary, 'files', 'staging', 'drops'),
    heldDir: join(vespiary, 'files', 'staging', 'held'),
    auditFile,
    protectedPaths: [vespiary],
    clock,
    enabled: async () => state.enabled,
  };
  const shared = shareState(shareOptions);
  /** @type {FileShare} */
  const share = createFileShare(shareOptions, shared);
  /** @type {FileHolds} */
  const holds = createFileHolds(shared);

  return {
    share,
    holds,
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

/**
 * A refused drop must leave neither a part nor an inbox entry.
 *
 * @param {{ share: FileShare, inbox: string, vespiary: string }} node - The fixture
 * @returns {Promise<void>}
 */
const expectRefusedDrop = async node => {
  await rejectsWith(
    drop(node.share, { name: 'note.txt', data: Buffer.from('note') }),
    'E_FORBIDDEN'
  );
  await rejectsWith(
    node.share['files.commit']({
      root: 'inbox',
      upload: 'upload-0001',
      name: 'note.txt',
      size: 4,
      sha256: sha('note'),
    }),
    'E_FORBIDDEN'
  );
  const entries = await readdir(node.inbox);
  assert.deepEqual(entries, []);
  await rejectsWith(
    statFile(join(node.vespiary, 'files', 'staging')),
    'ENOENT'
  );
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

    assert.equal(byName.outbox.mode, 'outbox');
    assert.equal(byName.docs.maxFileBytes, 4);
    assert.ok(!JSON.stringify(manifest).includes(node.home));
    if (!supported) {
      for (const root of manifest.roots) {
        assert.match(root.problem, /Linux with .*proc/);
      }
      return;
    }
    assert.equal(byName.outbox.problem, null);
    assert.match(byName.gone.problem, /does not exist/);
    assert.match(byName.everything.problem, /home folder/);
    assert.match(byName.keys.problem, /deny pattern/);
  });

  it('refuses a root holding Vespiary own files', async () => {
    await using node = await setup({
      extraRoots: [{ name: 'own', path: '~/.vespiary', mode: 'read' }],
    });
    const manifest = await node.share['files.roots']({});
    const own = manifest.roots.find((/** @type {any} */ r) => r.name === 'own');

    assert.match(own.problem, supported ? /own files/ : /Linux with .*proc/);
    await rejectsWith(
      node.share['files.ls']({ root: 'own' }),
      supported ? 'E_CONFLICT' : 'E_FORBIDDEN'
    );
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

/**
 * @param {FileShare} share - The node's handlers
 * @returns {Promise<void>}
 */
const expectRefusedRead = async share => {
  await rejectsWith(
    share['files.read']({ root: 'outbox', path: 'hello.txt', offset: 0 }),
    'E_FORBIDDEN'
  );
};

describe('file share reads', () => {
  it('lists a folder, hiding denied entries, to a depth', async () => {
    await using node = await setup();
    if (!supported) {
      await rejectsWith(
        node.share['files.ls']({ root: 'outbox' }),
        'E_FORBIDDEN'
      );
      return;
    }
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
    if (!supported) {
      await rejectsWith(
        node.share['files.ls']({ root: 'outbox' }),
        'E_FORBIDDEN'
      );
      return;
    }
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

  it('answers for a file dated before 1970 as the primary accepts it', async () => {
    await using node = await setup();
    const old = new Date('1969-12-31T00:00:00Z');
    const file = join(node.outbox, 'hello.txt');
    await utimes(file, old, old);
    // Windows reads such a date back as one far in the future.
    const { mtimeMs } = await statFile(file);
    const pending = node.share['files.ls']({ root: 'outbox' });

    if (!supported) {
      await rejectsWith(pending, 'E_FORBIDDEN');
      return;
    }
    const listed = await pending;
    const { entries } = FILE_OP_RESULTS['files.ls'].parse(listed);

    assert.equal(entries[0]?.mtime, mtimeMs);
  });

  it('stats a file with its sha256', async () => {
    await using node = await setup();
    const pending = node.share['files.stat']({
      root: 'outbox',
      path: 'hello.txt',
      hash: true,
    });

    if (!supported) {
      await rejectsWith(pending, 'E_FORBIDDEN');
      return;
    }
    const info = await pending;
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

  it('refuses a parent swapped after resolution', async t => {
    await using node = await setup();
    if (!supported) {
      await expectRefusedRead(node.share);
      return;
    }
    const dir = join(node.outbox, 'sub');
    const file = await fs.realpath(join(dir, 'a.txt'));
    await writeFile(join(node.outside, 'a.txt'), 'outside');
    const original = fs.realpath;
    let swapped = false;
    t.mock.method(fs, 'realpath', async (/** @type {string} */ path) => {
      const resolved = await original(path);
      if (resolved === file && !swapped) {
        await rename(dir, `${dir}-old`);
        await symlink(node.outside, dir, 'dir');
        swapped = true;
      }
      return resolved;
    });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    await assert.rejects(
      node.share['files.read']({
        root: 'outbox',
        path: 'sub/a.txt',
        offset: 0,
      })
    );
    assert.ok(swapped);
  });

  it('reads a file in chunks to its end', async t => {
    await using node = await setup();
    if (!supported) {
      const opened = t.mock.method(fs, 'open');
      const read = t.mock.method(fs, 'readFile');
      syncBuiltinESMExports();
      t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      });
      await expectRefusedRead(node.share);
      assert.equal(opened.mock.callCount(), 0);
      assert.equal(read.mock.callCount(), 0);
      return;
    }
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
    if (!supported) {
      await expectRefusedRead(node.share);
      return;
    }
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

  it('follows links only within the root', async () => {
    await using node = await setup();
    if (!supported) {
      await expectRefusedRead(node.share);
      return;
    }
    await symlink(node.outside, join(node.outbox, 'escape'), 'dir');
    await symlink(
      join(node.outside, 'secret.txt'),
      join(node.outbox, 'secret.txt'),
      'file'
    );
    await symlink(
      join(node.outbox, 'hello.txt'),
      join(node.outbox, 'alias.txt'),
      'file'
    );
    await symlink(
      join(node.outbox, 'server.pem'),
      join(node.outbox, 'cert.txt'),
      'file'
    );
    await symlink(node.vespiary, join(node.outbox, 'own'), 'dir');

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
    if (!supported) {
      await expectRefusedRead(node.share);
      return;
    }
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
    if (!supported) {
      await rejectsWith(
        node.share['files.ls']({ root: 'outbox' }),
        'E_FORBIDDEN'
      );
      return;
    }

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
    if (!supported) {
      await expectRefusedDrop(node);
      return;
    }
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
    if (!supported) {
      await expectRefusedDrop(node);
      return;
    }
    const data = Buffer.from('once');
    const landed = await drop(node.share, { name: 'once.txt', data });
    node.clock.advance(COMMIT_MEMORY_MS - 1);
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

  it('reports whether a drop was marked as foreign', async () => {
    await using node = await setup();
    if (!supported) {
      await expectRefusedDrop(node);
      return;
    }
    const landed = await drop(node.share, {
      name: 'm.txt',
      data: Buffer.from('x'),
    });

    assert.equal(landed.marked, ['darwin', 'win32'].includes(process.platform));
  });

  it('lands an empty file', async () => {
    await using node = await setup();
    if (!supported) {
      await expectRefusedDrop(node);
      return;
    }
    const landed = await drop(node.share, {
      name: 'empty.txt',
      data: Buffer.alloc(0),
    });

    assert.equal(landed.size, 0);
  });

  it('refuses executables, paths and denied names', async () => {
    await using node = await setup();
    if (!supported) {
      await expectRefusedDrop(node);
      return;
    }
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
    if (!supported) {
      await expectRefusedDrop(node);
      return;
    }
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

  it('never writes through a symlink in staging or the inbox', async () => {
    await using node = await setup();
    if (!supported) {
      await expectRefusedDrop(node);
      return;
    }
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
  });

  it('removes parts left for a day', async () => {
    await using node = await setup();
    if (!supported) {
      await expectRefusedDrop(node);
      return;
    }
    const staging = join(node.vespiary, 'files', 'staging', 'drops');
    const old = join(staging, 'stale-0001.part');

    await mkdir(staging, { recursive: true });
    await writeFile(old, 'old');

    const past = new Date(node.clock.now() - 2 * 24 * 60 * 60 * 1000);

    await utimes(old, past, past);
    await drop(node.share, { name: 'new.txt', data: Buffer.from('new') });
    const got6 = await readdir(staging);

    assert.deepEqual(got6, []);
  });

  it('lands a drop once that is committed again while it lands', async () => {
    await using node = await setup();
    const data = Buffer.from('hello');
    await node.share['files.write']({
      root: 'inbox',
      upload: 'upload-0001',
      offset: 0,
      size: data.length,
      data: data.toString('base64'),
    });
    const commit = () =>
      node.share['files.commit']({
        root: 'inbox',
        upload: 'upload-0001',
        name: 'once.txt',
        size: data.length,
        sha256: sha(data),
      });
    const [first, again] = await Promise.all([commit(), commit()]);
    assert.deepEqual(again, first);
    const files = await readdir(node.inbox);
    assert.deepEqual(files, ['once.txt']);
  });

  it('counts drops that land at once against the quota together', async () => {
    await using node = await setup({ limits: { inboxQuotaBytes: 6 } });
    const drops = ['aaaaa', 'bbbbb'].map((text, index) =>
      drop(node.share, {
        name: `${text}.txt`,
        data: Buffer.from(text),
        upload: `upload-000${index}`,
      })
    );
    const landed = await Promise.allSettled(drops);
    assert.deepEqual(landed.map(({ status }) => status).toSorted(), [
      'fulfilled',
      'rejected',
    ]);
    const files = await readdir(node.inbox);
    assert.equal(files.length, 1);
  });
});

describe('file share holds', () => {
  it('holds every drop and no fetch when the config says nothing', () => {
    const shared = shareState({
      config: { roots: [], deny: [], limits: { ...FILE_LIMITS } },
      home: tmpdir(),
      stagingDir: '',
      heldDir: '',
      auditFile: '',
      protectedPaths: [],
      clock: createManualClock(Date.now()),
      enabled: async () => true,
    });

    assert.deepEqual(shared.confirm, { drops: true, fetches: false });
  });

  it('holds a drop, then lands it on accept', async () => {
    await using node = await setup({
      confirm: { drops: true, fetches: false },
    });
    if (!supported) {
      await expectRefusedDrop(node);
      return;
    }
    const data = Buffer.from('for the person');
    const answer = await drop(node.share, { name: 'note.txt', data });

    assert.equal(answer.held, true);
    assert.equal(answer.marked, false);
    const empty = await readdir(node.inbox);

    assert.deepEqual(empty, []);

    const again = await drop(node.share, { name: 'note.txt', data });

    assert.deepEqual(again, answer, 'a resent commit holds nothing twice');

    const holds = await node.holds.list();

    assert.equal(holds.length, 1);
    assert.equal(holds[0].kind, 'drop');
    assert.equal(holds[0].path, 'note.txt');
    assert.equal(holds[0].sha256, sha(data));

    const landed = await node.holds.accept(holds[0].id);

    assert.equal(landed.name, 'note.txt');
    const text = await readFile(join(node.inbox, 'note.txt'), 'utf8');

    assert.equal(text, 'for the person');
    const after = await node.holds.list();

    assert.deepEqual(after, []);
    await rejectsWith(node.holds.accept(holds[0].id), 'E_NOT_FOUND');
    await rejectsWith(node.holds.accept('../../etc'), 'E_INVALID');

    const audit = await readFile(node.auditFile, 'utf8');

    assert.match(audit, /"op":"accept"/);
  });

  it('deletes a rejected drop, and keeps held bytes within the quota', async () => {
    await using node = await setup({
      confirm: { drops: true, fetches: false },
      limits: { inboxQuotaBytes: 10 },
    });
    if (!supported) {
      await expectRefusedDrop(node);
      return;
    }

    await drop(node.share, { name: 'a.txt', data: Buffer.from('123456') });
    await rejectsWith(
      drop(node.share, {
        name: 'b.txt',
        data: Buffer.from('123456'),
        upload: 'upload-0002',
      }),
      'E_CONFLICT'
    );

    const [held] = await node.holds.list();
    const gone = await node.holds.reject(held.id);

    assert.equal(gone.path, 'a.txt');
    const left = await readdir(join(node.vespiary, 'files', 'staging', 'held'));

    assert.deepEqual(left, []);
    const audit = await readFile(node.auditFile, 'utf8');

    assert.match(audit, /"op":"reject"/);
  });

  it('accepts nothing while file sharing is off, and forgets holds after a week', async () => {
    await using node = await setup({
      confirm: { drops: true, fetches: false },
    });
    if (!supported) {
      await expectRefusedDrop(node);
      return;
    }

    await drop(node.share, { name: 'a.txt', data: Buffer.from('a') });
    const [held] = await node.holds.list();

    node.state.enabled = false;
    await rejectsWith(node.holds.accept(held.id), 'E_FORBIDDEN');
    node.clock.set(held.at + HOLD_MS);
    const waiting = await node.holds.list();
    assert.deepEqual(waiting, [held]);
    node.clock.advance(1);
    const expired = await node.holds.list();

    assert.deepEqual(expired, []);
  });

  it('serves a read root only once the person on the node allows the file', async () => {
    const dir = await tempDirectory('vsp-papers-');
    await using node = await setup({
      confirm: { drops: false, fetches: true },
      extraRoots: [{ name: 'papers', path: dir.path, mode: 'read' }],
    });
    await using _dir = dir;
    await writeFile(join(dir.path, 'notes.md'), '# notes');
    const stat = () =>
      node.share['files.stat']({
        root: 'papers',
        path: 'notes.md',
        hash: true,
      });

    if (!supported) {
      await rejectsWith(stat(), 'E_FORBIDDEN');
      return;
    }
    await rejectsWith(stat(), 'E_CONFLICT');
    await rejectsWith(
      node.share['files.read']({ root: 'papers', path: 'notes.md', offset: 0 }),
      'E_CONFLICT'
    );
    const plain = await node.share['files.stat']({
      root: 'papers',
      path: 'notes.md',
    });

    assert.equal(plain.sha256, null, 'a stat without a hash never waits');
    const outbox = await node.share['files.read']({
      root: 'outbox',
      path: 'hello.txt',
      offset: 0,
    });

    assert.equal(outbox.eof, true, 'an outbox never waits');

    const holds = await node.holds.list();

    assert.equal(holds.length, 1, 'asking twice holds once');
    assert.equal(holds[0].kind, 'fetch');
    await node.holds.accept(holds[0].id);
    const allowed = await stat();

    assert.equal(allowed.sha256, sha('# notes'));
    const chunk = await node.share['files.read']({
      root: 'papers',
      path: 'notes.md',
      offset: 0,
    });

    assert.equal(Buffer.from(chunk.data, 'base64').toString(), '# notes');

    const later = new Date(holds[0].mtime + 60_000);

    await utimes(join(dir.path, 'notes.md'), later, later);
    await rejectsWith(stat(), 'E_CONFLICT');
    const [changed] = await node.holds.list();

    await node.holds.accept(changed.id);
    await stat();
    node.clock.advance(ALLOWED_FETCH_MS + 1);
    await rejectsWith(stat(), 'E_CONFLICT');
  });

  it('refuses a hold that expired, even unlisted', async () => {
    await using node = await setup({
      confirm: { drops: true, fetches: false },
    });
    if (!supported) {
      await expectRefusedDrop(node);
      return;
    }

    await drop(node.share, { name: 'old.txt', data: Buffer.from('old') });
    const held = await readdir(join(node.vespiary, 'files', 'staging', 'held'));
    const id = /** @type {string} */ (
      held.find(name => name.endsWith('.json'))
    ).replace(/\.json$/, '');

    node.clock.advance(HOLD_MS + 1);
    await rejectsWith(node.holds.accept(id), 'E_NOT_FOUND');
    const inbox = await readdir(node.inbox);

    assert.deepEqual(inbox, []);
  });

  it('lists again a drop a stopped daemon left claimed mid-decision', async () => {
    await using node = await setup({
      confirm: { drops: true, fetches: false },
    });
    if (!supported) {
      await expectRefusedDrop(node);
      return;
    }

    await drop(node.share, { name: 'left.txt', data: Buffer.from('left') });
    const heldDir = join(node.vespiary, 'files', 'staging', 'held');
    const names = await readdir(heldDir);
    const [record] = names.filter(name => name.endsWith('.json'));
    const id = String(record).replace(/\.json$/, '');

    await rename(join(heldDir, `${id}.json`), join(heldDir, `${id}.claimed`));
    const [listed] = await node.holds.list();

    assert.equal(listed?.id, id);
    await node.holds.accept(id);
    const inbox = await readdir(node.inbox);

    assert.deepEqual(inbox, ['left.txt']);
  });

  it('keeps at most MAX_FETCH_HOLDS fetches waiting, dropping the oldest', async () => {
    const clock = createManualClock(Date.now());
    const state = /** @type {any} */ ({ clock, fetchHolds: new Map() });

    for (let i = 0; i <= MAX_FETCH_HOLDS; i += 1) {
      clock.advance(1);
      await rejectsWith(
        requireAllowedFetch(state, {
          root: 'papers',
          rel: `f${i}`,
          size: 1,
          mtime: 0,
        }),
        'E_CONFLICT'
      );
    }

    assert.equal(state.fetchHolds.size, MAX_FETCH_HOLDS);
    const paths = new Set(
      [...state.fetchHolds.values()].map(hold => hold.path)
    );

    assert.ok(!paths.has('f0'), 'the oldest went');
    assert.ok(paths.has(`f${MAX_FETCH_HOLDS}`));
  });

  it('decides a drop once when two decisions race', async () => {
    await using node = await setup({
      confirm: { drops: true, fetches: false },
    });
    if (!supported) {
      await expectRefusedDrop(node);
      return;
    }

    await drop(node.share, { name: 'a.txt', data: Buffer.from('a') });
    const [first] = await node.holds.list();
    const accepts = await Promise.allSettled([
      node.holds.accept(first.id),
      node.holds.accept(first.id),
    ]);

    assert.deepEqual(accepts.map(outcome => outcome.status).toSorted(), [
      'fulfilled',
      'rejected',
    ]);
    const once = await readdir(node.inbox);

    assert.deepEqual(once, ['a.txt']);

    await drop(node.share, {
      name: 'b.txt',
      data: Buffer.from('b'),
      upload: 'upload-0002',
    });
    const [second] = await node.holds.list();
    const [accepted, rejected] = await Promise.allSettled([
      node.holds.accept(second.id),
      node.holds.reject(second.id),
    ]);
    const landed = await readdir(node.inbox);

    assert.notEqual(accepted.status, rejected.status, 'one decision wins');
    assert.equal(
      landed.includes('b.txt'),
      accepted.status === 'fulfilled',
      'a rejected drop never lands'
    );
  });

  it('holds drops one at a time against the quota, and refunds a drop it could not keep', async () => {
    await using node = await setup({
      confirm: { drops: true, fetches: false },
      limits: { inboxQuotaBytes: 10 },
    });
    if (!supported) {
      await expectRefusedDrop(node);
      return;
    }
    const both = await Promise.allSettled([
      drop(node.share, { name: 'a.txt', data: Buffer.from('123456') }),
      drop(node.share, {
        name: 'b.txt',
        data: Buffer.from('654321'),
        upload: 'upload-0002',
      }),
    ]);

    assert.deepEqual(both.map(outcome => outcome.status).toSorted(), [
      'fulfilled',
      'rejected',
    ]);

    await using other = await setup({
      confirm: { drops: true, fetches: false },
    });
    // A file where the held folder should be: the drop can't be kept.
    await mkdir(join(other.vespiary, 'files', 'staging'), { recursive: true });
    await writeFile(join(other.vespiary, 'files', 'staging', 'held'), 'x');
    await assert.rejects(
      drop(other.share, { name: 'c.txt', data: Buffer.from('ccc') })
    );
    const manifest = await other.share['files.roots']({});

    assert.equal(manifest.usedToday, 0);
  });

  it('never takes a fetch as allowed from a file on disk', async () => {
    const dir = await tempDirectory('vsp-forged-');
    await using node = await setup({
      confirm: { drops: false, fetches: true },
      extraRoots: [{ name: 'papers', path: dir.path, mode: 'read' }],
    });
    await using _dir = dir;
    await writeFile(join(dir.path, 'notes.md'), '# notes');
    const id = `fetch-${sha('papers\0notes.md').slice(0, 32)}`;
    const real = await statFile(join(dir.path, 'notes.md'));
    const heldDir = join(node.vespiary, 'files', 'staging', 'held');

    await mkdir(heldDir, { recursive: true });
    await writeFile(
      join(heldDir, `${id}.json`),
      JSON.stringify({
        id,
        kind: 'fetch',
        root: 'papers',
        path: 'notes.md',
        size: real.size,
        sha256: null,
        mtime: real.mtimeMs,
        at: Date.now(),
        allowedUntil: Date.now() + 1e9,
      })
    );
    await rejectsWith(
      node.share['files.stat']({
        root: 'papers',
        path: 'notes.md',
        hash: true,
      }),
      supported ? 'E_CONFLICT' : 'E_FORBIDDEN'
    );
  });
});
