import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { createSecrets, loadMasterKey, parseMasterKey } from '../secrets.mjs';

const dir = await mkdtemp(join(tmpdir(), 'vespiary-secrets-'));
after(() => rm(dir, { recursive: true, force: true }));

describe('secrets', () => {
  it('seals and opens with AES-256-GCM bound to its AAD', () => {
    const secrets = createSecrets(Buffer.alloc(32, 1));
    const sealed = secrets.seal('hunter2', 'secret:s_1');
    assert.notEqual(sealed.ciphertext.toString(), 'hunter2');
    assert.equal(sealed.nonce.length, 12);
    assert.equal(secrets.open(sealed, 'secret:s_1').toString(), 'hunter2');
    assert.throws(() => secrets.open(sealed, 'secret:s_2'), {
      code: 'E_INTERNAL',
    });
    const tampered = { ...sealed, ciphertext: Buffer.from(sealed.ciphertext) };
    tampered.ciphertext[0] ^= 1;
    assert.throws(() => secrets.open(tampered, 'secret:s_1'), {
      code: 'E_INTERNAL',
    });
  });

  it('uses a fresh nonce per seal and round-trips the string form', () => {
    const secrets = createSecrets(Buffer.alloc(32, 2));
    const a = secrets.sealToString('value', 'x');
    const b = secrets.sealToString('value', 'x');
    assert.notEqual(a, b);
    assert.match(a, /^v1\./);
    assert.equal(secrets.openString(a, 'x').toString(), 'value');
    assert.throws(() => createSecrets(Buffer.alloc(32, 3)).openString(a, 'x'));
  });

  it('opens a value only with its whole tag and nonce', () => {
    const secrets = createSecrets(Buffer.alloc(32, 4));
    const sealed = secrets.seal('hunter2', 'secret:s_1');
    // As a store of an earlier version holds it.
    const stored = {
      nonce: new Uint8Array(sealed.nonce),
      ciphertext: new Uint8Array(sealed.ciphertext),
      tag: new Uint8Array(sealed.tag),
    };
    assert.equal(
      secrets
        .open(/** @type {typeof sealed} */ (stored), 'secret:s_1')
        .toString(),
      'hunter2'
    );
    const wrong = { code: 'E_INTERNAL', message: /could not be decrypted/ };
    for (const length of [0, 4, 8, 12, 13, 14, 15]) {
      const tag = sealed.tag.subarray(0, length);
      assert.throws(
        () => secrets.open({ ...sealed, tag }, 'secret:s_1'),
        wrong,
        `a tag of ${length} bytes`
      );
    }
    for (const nonce of [sealed.nonce.subarray(0, 8), Buffer.alloc(16)]) {
      assert.throws(
        () => secrets.open({ ...sealed, nonce }, 'secret:s_1'),
        wrong
      );
    }
    const [version, nonce, ciphertext, tag = ''] = secrets
      .sealToString('value', 'x')
      .split('.');
    assert.throws(
      () =>
        secrets.openString(
          [version, nonce, ciphertext, tag.slice(0, 6)].join('.'),
          'x'
        ),
      wrong
    );
  });

  it('parses raw, base64 and hex keys and rejects others', () => {
    const key = Buffer.alloc(32, 9);
    assert.deepEqual(parseMasterKey(key), key);
    assert.deepEqual(parseMasterKey(key.toString('base64')), key);
    assert.deepEqual(parseMasterKey(`${key.toString('hex')}\n`), key);
    assert.deepEqual(parseMasterKey(key.toString('base64url')), key);
    assert.throws(() => parseMasterKey('short'), { code: 'E_INVALID' });
  });

  it('creates the master key file 0600 once and reuses it', async () => {
    const file = join(dir, 'nested', 'master.key');
    const first = await loadMasterKey({ file });
    assert.equal(first.created, true);
    // One handle for both checks, so the mode and the text are the same
    // file's.
    await using handle = await open(file);
    const info = await handle.stat();
    assert.equal(info.mode & 0o777, 0o600);
    const text = await handle.readFile('utf8');
    assert.match(text, /^[A-Za-z0-9+/]{43}=\n$/);
    const second = await loadMasterKey({ file });
    assert.equal(second.created, false);
    assert.deepEqual(second.key, first.key);
  });

  it('reads the key from an environment variable', async () => {
    const key = Buffer.alloc(32, 4);
    const loaded = await loadMasterKey(
      { env: 'VSP_KEY' },
      { VSP_KEY: key.toString('base64') }
    );
    assert.deepEqual(loaded.key, key);
    await assert.rejects(loadMasterKey({ env: 'VSP_MISSING' }, {}), {
      code: 'E_INVALID',
    });
  });

  it('rejects a corrupt key file instead of replacing it', async () => {
    const file = join(dir, 'bad.key');
    await writeFile(file, 'not a key');
    await assert.rejects(loadMasterKey({ file }), { code: 'E_INVALID' });
  });

  it('names a primary by its master key alone, without revealing the key', () => {
    const key = Buffer.alloc(32, 1);
    const { primaryId, keyId } = createSecrets(key);
    assert.match(primaryId, /^[\w-]{22}$/);
    assert.equal(createSecrets(key).primaryId, primaryId);
    assert.notEqual(createSecrets(Buffer.alloc(32, 2)).primaryId, primaryId);
    const decoded = Buffer.from(primaryId, 'base64url').toString('hex');
    assert.ok(!decoded.startsWith(keyId), 'nor a plain hash of it');
  });

  it('fingerprints with a key derived from the master key, never a plain hash of the value', () => {
    const one = createSecrets(Buffer.alloc(32, 1));
    const two = createSecrets(Buffer.alloc(32, 2));
    assert.match(one.fingerprint('abc'), /^[0-9a-f]{8}$/);
    assert.equal(one.fingerprint('abc'), one.fingerprint('abc'));
    assert.notEqual(one.fingerprint('abc'), one.fingerprint('abd'));
    assert.notEqual(one.fingerprint('abc'), two.fingerprint('abc'));
    assert.notEqual(
      one.fingerprint('abc'),
      createHash('sha256').update('abc').digest('hex').slice(0, 8)
    );
  });
});
