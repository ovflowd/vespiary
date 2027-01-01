import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { Client } from 'pg';

import {
  checkLocalDatabase,
  linuxFamily,
  localStoreUrl,
} from '../local-postgres.mjs';
import { tempDir } from './fixtures/cli.mjs';

const PG_URL = process.env.VESPIARY_TEST_PG_URL;

describe('the PostgreSQL of this machine', () => {
  /** @type {{ dir: string, cleanup: () => Promise<void> }} */
  let temp;

  before(async () => {
    temp = await tempDir('vsp-os-');
  });
  after(async () => {
    await temp.cleanup();
  });

  it('is set up by Vespiary on Debian, Ubuntu and Arch', async () => {
    const file = join(temp.dir, 'os-release');

    for (const [text, family] of [
      ['ID=debian\n', 'debian'],
      ['ID=ubuntu\nID_LIKE=debian\n', 'debian'],
      ['ID=linuxmint\nID_LIKE="ubuntu debian"\n', 'debian'],
      ['ID=cachyos\nID_LIKE=arch\n', 'arch'],
      ['ID=fedora\nVERSION_ID=43\n', null],
      ['ID="rocky"\nID_LIKE="rhel centos fedora"\n', null],
    ]) {
      await writeFile(file, String(text));
      const found = await linuxFamily(file);
      assert.equal(found, family, String(text));
    }

    const none = await linuxFamily(join(temp.dir, 'none'));
    assert.equal(none, null);
  });

  it('is reached over its socket, with no password', () => {
    assert.equal(
      localStoreUrl('vespiary'),
      'postgres:///vespiary?host=/var/run/postgresql&user=vespiary'
    );
    const client = new Client({ connectionString: localStoreUrl('alice') });
    assert.equal(client.host, '/var/run/postgresql');
    assert.equal(client.user, 'alice');
    assert.equal(client.database, 'vespiary');
  });

  it('says so when nothing answers', async () => {
    const found = await checkLocalDatabase(
      `postgres:///vespiary?host=${temp.dir}&user=alice`
    );
    assert.match(String(found.problem), /not ready/);
  });

  it(
    'takes a role that only owns its database, and no stronger one',
    { skip: !PG_URL },
    async t => {
      const role = `vsp_weak_${randomBytes(4).toString('hex')}`;
      const password = randomBytes(12).toString('hex');
      const admin = new Client({ connectionString: PG_URL });
      await admin.connect();
      t.after(async () => {
        await admin.query(`DROP ROLE IF EXISTS ${role}`);
        await admin.end();
      });
      const strong = await checkLocalDatabase(String(PG_URL));
      assert.match(String(strong.problem), /may do more/);

      await admin.query(
        `CREATE ROLE ${role} LOGIN NOSUPERUSER PASSWORD '${password}'`
      );
      const url = new URL(String(PG_URL));
      url.username = role;
      url.password = password;
      const weak = await checkLocalDatabase(url.href);
      assert.equal(weak.problem, null);

      await admin.query(`ALTER ROLE ${role} CREATEDB`);
      const more = await checkLocalDatabase(url.href);
      assert.match(String(more.problem), /may do more/);
    }
  );
});
