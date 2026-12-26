import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtempDisposable,
  readdir,
  readFile,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';

import { hasErrorCode } from '#core/errors.mjs';
import { createBackupService } from '#services/backup.mjs';
import { startTestDaemon } from '#test/daemon.mjs';

import { saveBackup } from '../commands/backup.mjs';
import { cli, tempDir } from './fixtures/cli.mjs';

/** @import { CliResult } from './fixtures/cli.mjs' */
/** @import { SavedBackup } from '../commands/backup.mjs' */
/** @import { Store } from '#store/types.d.ts' */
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

  it("saves a checked, owner-only copy through the daemon's connection, and audits it", async () => {
    const file = join(temp.dir, 'copy.db');
    const result = await backup([file, '--json']);

    assert.equal(result.code, 0, result.stderr);

    const saved = result.json();
    const bytes = await readFile(file);
    const info = await stat(file);
    const db = new DatabaseSync(file, { readOnly: true });
    const row = db
      .prepare("SELECT value FROM kv WHERE namespace = 'test' AND key = 'kept'")
      .get();

    db.close();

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

    assert.deepEqual(left, ['copy.db'], 'no temporary file is left');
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
    assert.equal(replaced.subarray(0, 15).toString(), 'SQLite format 3');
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
  it('sends a PostgreSQL store to pg_dump', async () => {
    const service = createBackupService({
      store: /** @type {Store} */ ({ driver: 'postgres' }),
      paths: /** @type {any} */ ({ run: '/nonexistent' }),
    });

    await assert.rejects(service.create(), /pg_dump/);
  });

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
    const run = await readdir(join(d.home, 'run'));

    await made.handle.close();

    assert.ok(made.size > 0);
    assert.ok(
      run.every(name => !name.startsWith('backup-')),
      'the leftover is gone, and the copy is only open'
    );
  });
});
