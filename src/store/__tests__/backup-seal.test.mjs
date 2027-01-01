import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempDisposable, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { pathExistsSync } from '#core/file-entry.mjs';
import { createLogger } from '#core/logger.mjs';

import {
  BACKUP_KEY_FILE,
  ensureBackupKey,
  formatKey,
  newBackupKey,
  parseKey,
  readBackupKey,
} from '../backup-key.mjs';
import { CHUNK_BYTES, openSealedFile, sealFile } from '../backup-seal.mjs';

const KEY = randomBytes(32);
const ABOUT = { key: KEY, at: 1_800_000_000_000, version: '0.3.0' };
const TAG = 16;

/** @type {Awaited<ReturnType<typeof mkdtempDisposable>>} */
let temp;
/** @type {Buffer} */
let plain;
/** @type {Buffer} */
let sealed;
/** How long the clear part is. */
let header = 0;
let files = 0;

/**
 * @param {Buffer} bytes - What the file holds
 * @returns {Promise<string>} A new file
 */
const file = async bytes => {
  files += 1;
  const path = join(temp.path, `f${files}`);
  await writeFile(path, bytes);

  return path;
};

before(async () => {
  temp = await mkdtempDisposable(join(tmpdir(), 'vsp-seal-'));
  // Two whole chunks and a part of one.
  plain = randomBytes(2 * CHUNK_BYTES + 1000);
  const source = await file(plain);
  const dest = join(temp.path, 'sealed');
  await sealFile(source, dest, ABOUT);
  sealed = await readFile(dest);
  header = 12 + sealed.readUInt32BE(8);
});

after(async () => {
  await temp.remove();
});

/**
 * Opens bytes as a backup, and checks that no plain file is left where they
 * do not verify.
 *
 * @param {Buffer} bytes - The file
 * @param {Buffer} [key] - The key
 * @returns {Promise<void>}
 */
const refuses = async (bytes, key = KEY) => {
  const source = await file(bytes);
  const dest = `${source}.plain`;

  await assert.rejects(
    openSealedFile(source, { key, dest }),
    /refused|not an encrypted backup|another key/
  );
  assert.ok(!pathExistsSync(dest), 'no plain bytes are left');
};

/**
 * @param {number} index - A chunk
 * @returns {Buffer} It, as sealed
 */
const chunk = index => {
  const from = header + index * (CHUNK_BYTES + TAG);

  return sealed.subarray(from, from + CHUNK_BYTES + TAG);
};

describe('an encrypted backup', () => {
  it('opens to the same bytes, owner-only, and hides them', async () => {
    const source = await file(sealed);
    const dest = `${source}.plain`;

    const opened = await openSealedFile(source, { key: KEY, dest });
    const back = await readFile(dest);
    const info = await stat(dest);
    const made = await stat(join(temp.path, 'sealed'));

    assert.ok(back.equals(plain));
    assert.equal(info.mode & 0o777, 0o600);
    assert.equal(made.mode & 0o777, 0o600);
    assert.deepEqual(
      [opened.header.at, opened.header.version, opened.header.format],
      [ABOUT.at, '0.3.0', 1]
    );
    assert.ok(!sealed.includes(plain.subarray(0, 64)));
    assert.ok(!sealed.includes(KEY));
  });

  it('encrypts each file with a key of its own', async () => {
    const source = await file(plain);
    const other = join(temp.path, 'other');
    await sealFile(source, other, ABOUT);
    const again = await readFile(other);

    assert.notEqual(
      again.subarray(header, header + 64).toString('hex'),
      sealed.subarray(header, header + 64).toString('hex')
    );
  });

  it('refuses a byte changed in a chunk', async () => {
    const changed = Buffer.from(sealed);
    changed[header + CHUNK_BYTES + 100] ^= 1;

    await refuses(changed);
  });

  it('refuses a changed header, also what no key is made from', async () => {
    const text = sealed.toString('latin1');
    const version = text.indexOf('"version":"0.3.0"') + '"version":"'.length;
    const changed = Buffer.from(sealed);
    changed[version] = '9'.charCodeAt(0);

    await refuses(changed);
  });

  it('refuses a file cut between two chunks, or inside one', async () => {
    await refuses(sealed.subarray(0, header + 2 * (CHUNK_BYTES + TAG)));
    await refuses(sealed.subarray(0, header + CHUNK_BYTES + TAG));
    await refuses(sealed.subarray(0, -1));
    await refuses(sealed.subarray(0, header));
  });

  it('refuses bytes or chunks added at the end', async () => {
    await refuses(Buffer.concat([sealed, Buffer.from('x')]));
    await refuses(Buffer.concat([sealed, chunk(0)]));
  });

  it('refuses chunks in another order', async () => {
    await refuses(
      Buffer.concat([
        sealed.subarray(0, header),
        chunk(1),
        chunk(0),
        sealed.subarray(header + 2 * (CHUNK_BYTES + TAG)),
      ])
    );
  });

  it('refuses another key, and a file that is no backup', async () => {
    await refuses(sealed, randomBytes(32));
    await refuses(Buffer.from('SQLite format 3\0 and more'));
  });

  it('holds an empty file and one of whole chunks', async () => {
    for (const size of [0, CHUNK_BYTES, 2 * CHUNK_BYTES]) {
      const bytes = randomBytes(size);
      const source = await file(bytes);
      await sealFile(source, `${source}.vbak`, ABOUT);
      await openSealedFile(`${source}.vbak`, {
        key: KEY,
        dest: `${source}.back`,
      });
      const back = await readFile(`${source}.back`);

      assert.ok(back.equals(bytes), `${size} bytes`);
    }
  });
});

describe('the backup key', () => {
  it('is made once, owner-only, and read back as it was saved', async () => {
    await using home = await mkdtempDisposable(join(tmpdir(), 'vsp-key-'));

    const none = await readBackupKey(home.path);
    const made = await ensureBackupKey(home.path, 1);
    const again = await ensureBackupKey(home.path, 2);
    const info = await stat(join(home.path, BACKUP_KEY_FILE));

    assert.equal(none, null);
    assert.equal(made.key.length, 32);
    assert.ok(again.key.equals(made.key));
    assert.equal(info.mode & 0o777, 0o600);
    assert.ok(parseKey(formatKey(made.key)).equals(made.key));
    assert.ok(
      parseKey(formatKey(made.key).toUpperCase().replaceAll('-', ' ')).equals(
        made.key
      )
    );

    const next = await newBackupKey(home.path, 3);

    assert.notEqual(next.id, made.id);
  });

  it('is never replaced where its file is damaged', async () => {
    await using home = await mkdtempDisposable(join(tmpdir(), 'vsp-key-'));
    const path = join(home.path, BACKUP_KEY_FILE);
    await writeFile(path, '{"key":"half');

    await assert.rejects(ensureBackupKey(home.path, 1), /is damaged/);
    const text = await readFile(path, 'utf8');

    assert.equal(text, '{"key":"half');
  });

  it('is masked in a log line that holds an upload’s headers', () => {
    /** @type {string[]} */
    const lines = [];
    const log = createLogger({
      destination: { write: line => void lines.push(line) },
    });
    const headers = { 'x-vespiary-backup-key': formatKey(KEY) };

    log.error({ req: { headers } }, 'failed');
    log.error({ headers }, 'failed');

    assert.equal(lines.length, 2);
    assert.ok(!lines.join('').includes(formatKey(KEY)), lines.join(''));
  });

  it('is not repeated in the message about a mistyped one', () => {
    const typed = `${'ab'.repeat(31)}zz`;

    assert.throws(
      () => parseKey(typed),
      error =>
        !(/** @type {Error} */ (error).message.includes(typed.slice(0, 8)))
    );
  });
});
