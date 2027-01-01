import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtempDisposable,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';

import { hasErrorCode } from '#core/errors.mjs';
import { formatKey, readBackupKey } from '#store/backup-key.mjs';
import { openSealedFile } from '#store/backup-seal.mjs';
import { startTestDaemon } from '#test/daemon.mjs';

import { saveBackup } from '../commands/backup.mjs';
import { cli, tempDir } from './fixtures/cli.mjs';

/** @import { CliResult } from './fixtures/cli.mjs' */
/** @import { SavedBackup } from '../commands/backup.mjs' */
/** @import { TestDaemon } from '#test/types.d.ts' */

const LINUX = process.platform === 'linux';

describe('vespiary backup', () => {
  /** @type {TestDaemon} */
  let d;
  /** @type {{ dir: string, cleanup: () => Promise<void> }} */
  let temp;

  before(async () => {
    d = await startTestDaemon();
    temp = await tempDir();
    await d.services.kv.set('test', 'kept', 1);
  });

  after(async () => {
    await d.stop();
    await temp.cleanup();
  });

  /**
   * @param {string[]} args
   * @returns {Promise<CliResult>}
   */
  const backup = args =>
    cli(['backup', ...args], { env: { VESPIARY_HOME: d.home } });

  it("saves a checked, owner-only, encrypted copy through the daemon's connection, and audits it", async () => {
    const file = join(temp.dir, 'copy.vbak');
    const result = await backup([file, '--json']);

    assert.equal(result.code, 0, result.stderr);

    const saved = result.json();
    const bytes = await readFile(file);
    const info = await stat(file);
    const held = await readBackupKey(d.home);
    assert.ok(held);
    const plain = join(temp.dir, 'opened.db');
    await openSealedFile(file, { key: held.key, dest: plain });
    const db = new DatabaseSync(plain, { readOnly: true });
    const row = db
      .prepare("SELECT value FROM kv WHERE namespace = 'test' AND key = 'kept'")
      .get();

    db.close();
    await rm(plain);

    assert.equal(bytes.subarray(0, 8).toString(), 'VSPBAK1\n');
    assert.ok(!bytes.includes('SQLite format 3'), 'nothing in plain');
    assert.equal(saved.path, file);
    assert.equal(saved.size, bytes.length);
    assert.equal(
      saved.sha256,
      createHash('sha256').update(bytes).digest('hex')
    );
    assert.equal(info.mode & 0o777, 0o600);
    assert.ok(row, 'the copy has the daemon’s data');

    const entries = await d.services.audit.list({ action: 'store.backup' });

    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.data.sha256, saved.sha256);

    const left = await readdir(temp.dir);
    const run = await readdir(join(d.home, 'run'));

    assert.deepEqual(left, ['copy.vbak'], 'no temporary file is left');
    assert.ok(
      run.every(name => !name.startsWith('backup-')),
      'nor a copy in run/'
    );

    if (LINUX) {
      const files = await d.services.health.files();

      assert.deepEqual(files, { deleted: [], unlocked: [] });
    }
  });

  it('refuses to replace a file unless --force, and says so in text', async () => {
    const file = join(temp.dir, 'existing.db');

    await writeFile(file, 'keep me');

    const refused = await backup([file]);
    const kept = await readFile(file, 'utf8');

    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /exists: pass --force to replace it/);
    assert.equal(kept, 'keep me');

    const forced = await backup([file, '--force']);
    const replaced = await readFile(file);

    assert.equal(forced.code, 0, forced.stderr);
    assert.match(
      forced.stdout,
      /saved .*existing\.db \(.+, sha256 [0-9a-f]{64}\)/
    );
    assert.equal(replaced.subarray(0, 8).toString(), 'VSPBAK1\n');
  });

  it('gives a token below admin nothing, and writes nothing', async () => {
    const file = join(temp.dir, 'refused.db');
    const read = await d.services.tokens.create({
      label: 'viewer',
      role: 'observer',
    });
    const result = await cli(['backup', file, '--url', d.url], {
      env: { VESPIARY_HOME: d.home, VESPIARY_TOKEN: read.token },
    });

    assert.equal(result.code, 1);
    assert.match(result.stderr, /cannot do this/);

    const left = await readdir(temp.dir);

    assert.ok(!left.some(name => name.includes('refused.db')));
  });
});

/**
 * @param {string} home - The node of a stopped daemon
 * @param {string[]} args - The command
 * @returns {Promise<CliResult>} What it said
 */
const onNode = (home, args) => cli(args, { env: { VESPIARY_HOME: home } });

/**
 * A plain copy, as a backup from before 0.3.0.
 *
 * @param {TestDaemon} d - The daemon
 * @param {string} file - Where it goes
 * @returns {Promise<void>}
 */
const copyPlain = async (d, file) => {
  const made = await d.services.backup.create();
  const sealed = `${file}.vbak`;
  const bytes = await made.handle.readFile();
  await made.handle.close();
  await writeFile(sealed, bytes);
  const held = await readBackupKey(d.home);
  assert.ok(held);
  await openSealedFile(sealed, { key: held.key, dest: file });
};

/**
 * @param {TestDaemon} d - A daemon
 * @param {string[]} args - The command
 * @param {{ interactive?: boolean }} [options] - Whether at a terminal
 * @returns {Promise<CliResult>} What it said
 */
const run = (d, args, options) =>
  cli(args, { env: { VESPIARY_HOME: d.home }, ...options });

describe('the backup key on the command line', () => {
  it('prints it once to a terminal, and never into a log', async () => {
    await using d = await startTestDaemon();
    await using temp = await mkdtempDisposable(join(tmpdir(), 'vsp-key-'));
    /**
     * @param {string} name - The file's name
     * @returns {string} Where a copy goes
     */
    const to = name => join(temp.path, name);

    const unattended = await run(d, ['backup', to('a')]);
    const held = await readBackupKey(d.home);
    assert.ok(held);
    const key = formatKey(held.key);
    const atTerminal = await run(d, ['backup', to('b')], { interactive: true });
    const later = await run(d, ['backup', to('c')], { interactive: true });
    const shown = await run(d, ['backup-key', 'show', '--json']);
    const audited = await d.services.audit.list({
      action: 'store.backup-key.show',
    });

    assert.match(unattended.stderr, /vespiary backup-key show/);
    assert.ok(!`${unattended.stdout}${unattended.stderr}`.includes(key));
    assert.ok(atTerminal.stdout.includes(key), atTerminal.stderr);
    assert.ok(!later.stdout.includes(key));
    assert.equal(shown.json().key, key);
    assert.equal(audited.length, 2);
  });

  it('changes it only when asked twice', async () => {
    await using d = await startTestDaemon();
    await d.services.backup.add();
    const first = await readBackupKey(d.home);

    const unconfirmed = await run(d, ['backup-key', 'change']);
    const kept = await readBackupKey(d.home);
    const changed = await run(d, ['backup-key', 'change', '--yes']);
    const second = await readBackupKey(d.home);

    assert.match(unconfirmed.stderr, /open only with the old key/);
    assert.equal(kept?.id, first?.id);
    assert.equal(changed.code, 0, changed.stderr);
    assert.notEqual(second?.id, first?.id);
  });
});

describe('restoring an encrypted or a plain file', () => {
  it('asks for the key of another node, and refuses an edited file', async () => {
    await using d = await startTestDaemon();
    await using temp = await mkdtempDisposable(join(tmpdir(), 'vsp-key-'));
    const file = join(temp.path, 'copy.vbak');
    await d.services.kv.set('test', 'kept', 1);
    const saved = await onNode(d.home, ['backup', file]);
    const held = await readBackupKey(d.home);
    assert.ok(held);
    await d.services.kv.delete('test', 'kept');
    await d.services.backup.changeKey();
    await d.daemon.stop();
    const keyFile = join(temp.path, 'key');
    await writeFile(keyFile, `${formatKey(held.key)}\n`, { mode: 0o600 });
    const bytes = await readFile(file);
    const edited = join(temp.path, 'edited.vbak');
    bytes[bytes.length - 1] ^= 1;
    await writeFile(edited, bytes);

    const without = await onNode(d.home, ['restore', file, '--yes']);
    const plain = await onNode(d.home, ['restore', file, '--plain', '--yes']);
    const broken = await onNode(d.home, [
      'restore',
      edited,
      '--key-file',
      keyFile,
      '--yes',
    ]);
    const restored = await onNode(d.home, [
      'restore',
      file,
      '--key-file',
      keyFile,
      '--yes',
    ]);

    assert.equal(saved.code, 0, saved.stderr);
    assert.match(without.stderr, /--key-file/);
    assert.match(plain.stderr, /without --plain/);
    assert.match(broken.stderr, /refused/);
    assert.equal(restored.code, 0, restored.stderr);
  });

  it('takes a plain one only with --plain, and says it cannot check it', async () => {
    await using d = await startTestDaemon();
    await using temp = await mkdtempDisposable(join(tmpdir(), 'vsp-key-'));
    const file = join(temp.path, 'old.db');
    await d.services.health.version();
    await copyPlain(d, file);
    await d.daemon.stop();

    const refused = await onNode(d.home, ['restore', file, '--yes']);
    const restored = await onNode(d.home, [
      'restore',
      file,
      '--plain',
      '--yes',
    ]);

    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /cannot check.*--plain/);
    assert.equal(restored.code, 0, restored.stderr);
    assert.match(restored.stdout, /cannot check that nobody changed it/);
  });
});

/**
 * A daemon that answers the backup with this response.
 *
 * @param {Response} response
 * @returns {Parameters<typeof saveBackup>[0]}
 */
const daemonAnswering = response =>
  /** @type {any} */ ({ send: async () => response });

describe('saving a backup', () => {
  it('keeps nothing that does not match the SHA-256 the daemon sent', async () => {
    await using temp = await mkdtempDisposable(join(tmpdir(), 'vsp-backup-'));
    const file = join(temp.path, 'copy.db');
    const client = daemonAnswering(
      new Response('SQLite format 3\0', {
        headers: { 'x-vespiary-sha256': '0'.repeat(64) },
      })
    );

    await assert.rejects(
      saveBackup(client, file, { force: false }),
      /does not match the SHA-256/
    );

    const left = await readdir(temp.path);

    assert.deepEqual(left, []);
  });

  it('refuses a file created while the copy was on its way, unless --force', async () => {
    await using temp = await mkdtempDisposable(join(tmpdir(), 'vsp-backup-'));
    const file = join(temp.path, 'copy.db');
    const body = 'SQLite format 3\0';
    const sha256 = createHash('sha256').update(body).digest('hex');
    /**
     * @param {boolean} force
     * @returns {Promise<SavedBackup>}
     */
    const save = force =>
      saveBackup(
        /** @type {any} */ ({
          send: async () => {
            await writeFile(file, 'theirs');

            return new Response(body, {
              headers: { 'x-vespiary-sha256': sha256 },
            });
          },
        }),
        file,
        { force }
      );

    await assert.rejects(save(false), /exists: pass --force/);

    const kept = await readFile(file, 'utf8');
    const left = await readdir(temp.path);

    assert.equal(kept, 'theirs');
    assert.deepEqual(left, ['copy.db']);

    await save(true);

    const replaced = await readFile(file, 'utf8');

    assert.equal(replaced, body);
  });

  it("passes the daemon's refusal on", async () => {
    await using temp = await mkdtempDisposable(join(tmpdir(), 'vsp-backup-'));
    const client = daemonAnswering(
      Response.json(
        {
          error: {
            code: 'E_CONFLICT',
            message: 'the store is PostgreSQL: back it up with pg_dump',
          },
        },
        { status: 409 }
      )
    );

    await assert.rejects(
      saveBackup(client, join(temp.path, 'copy.db'), { force: false }),
      /pg_dump/
    );
  });
});

describe('the backup service', () => {
  it('makes one backup at a time, and clears what a stopped daemon left', async () => {
    await using d = await startTestDaemon();
    const leftover = join(d.home, 'run', 'backup-old');

    await mkdir(leftover);
    await writeFile(join(leftover, 'vespiary.db'), 'half a copy');

    const first = d.services.backup.create();

    await assert.rejects(d.services.backup.create(), error =>
      hasErrorCode(error, 'E_CONFLICT')
    );

    const made = await first;
    const left = await readdir(join(d.home, 'run'));

    await made.handle.close();

    assert.ok(made.size > 0);
    assert.ok(
      left.every(name => !name.startsWith('backup-')),
      'the leftover is gone, and the copy is only open'
    );
  });
});
