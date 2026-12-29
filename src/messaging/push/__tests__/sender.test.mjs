import assert from 'node:assert/strict';
import {
  createDecipheriv,
  createECDH,
  createPublicKey,
  hkdfSync,
  verify,
} from 'node:crypto';
import { it } from 'node:test';

import { createSecrets } from '#core/secrets.mjs';
import { deliverySchema } from '#services/notifications.mjs';
import { TEST_KEY } from '#test/services.mjs';

import { encrypt, sendPush, subscription } from '../sender.mjs';

/** Decode a Web Push value.
 * @param {string} s - Base64url
 * @returns {Buffer} Bytes
 */
const bytes = s => Buffer.from(s, 'base64url');
const endpoint = 'https://fcm.googleapis.com/wp/private';
const p256dh =
  'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4';
const auth = 'BTBZMqHH6r4Tts7J_aSIgg';
const sub = { endpoint, p256dh, auth };
const { vapid } = createSecrets(TEST_KEY);
it('matches RFC 8291 Appendix A without padding', () => {
  const pair = createECDH('prime256v1');
  pair.setPrivateKey(bytes('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'));
  const body = encrypt(
    sub,
    Buffer.from('When I grow up, I want to be a watermelon'),
    { salt: bytes('DGv6ra1nlYgDCS1FRnbzlw'), pair, size: 0 }
  );
  assert.deepEqual(
    body,
    Buffer.concat([
      bytes(
        'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8'
      ),
      bytes(
        '8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ'
      ),
    ])
  );
});
/** Open a single encrypted record as the browser.
 * @param {Buffer} body - Received bytes
 * @returns {unknown} Message
 */
function decrypt(body) {
  const client = createECDH('prime256v1');
  client.setPrivateKey(bytes('q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94'));
  const server = body.subarray(21, 86);
  const ikm = hkdfSync(
    'sha256',
    client.computeSecret(server),
    bytes(auth),
    Buffer.concat([
      Buffer.from('WebPush: info\0'),
      client.getPublicKey(),
      server,
    ]),
    32
  );
  const key = hkdfSync(
    'sha256',
    Buffer.from(ikm),
    body.subarray(0, 16),
    'Content-Encoding: aes128gcm\0',
    16
  );
  const nonce = hkdfSync(
    'sha256',
    Buffer.from(ikm),
    body.subarray(0, 16),
    'Content-Encoding: nonce\0',
    12
  );
  const cipher = createDecipheriv(
    'aes-128-gcm',
    Buffer.from(key),
    Buffer.from(nonce)
  );
  cipher.setAuthTag(body.subarray(-16));
  const plain = Buffer.concat([
    cipher.update(body.subarray(86, -16)),
    cipher.final(),
  ]);
  assert.equal(plain.length, 128);
  const end = plain.lastIndexOf(2);
  assert.ok(end > 0 && plain.subarray(end + 1).every(b => b === 0));
  return JSON.parse(plain.subarray(0, end).toString());
}
it('verifies cached ES256 and opens equal-sized messages with identical headers, ignoring redirects', async () => {
  let first;
  const salts = new Set();
  const pairs = new Set();
  for (const kind of [
    ...deliverySchema.shape.kinds.element.options,
    'job-failed',
    'job-finished',
    'test',
  ]) {
    let calls = 0;
    const result = await sendPush(
      vapid,
      sub,
      { kind, more: true },
      {
        now: 1000000 + salts.size * 1000,
        request: async (url, init) => {
          calls++;
          assert.equal(String(url), endpoint);
          assert.equal(init?.redirect, 'manual');
          assert.ok(init?.signal);
          const body = Buffer.from(/** @type {Uint8Array} */ (init?.body));
          assert.deepEqual(decrypt(body), { kind, more: true });
          salts.add(body.subarray(0, 16).toString('hex'));
          pairs.add(body.subarray(21, 86).toString('hex'));
          const headers = new Headers(init?.headers);
          const authorization = headers.get('authorization') ?? '';
          first ??= authorization;
          assert.deepEqual(Object.fromEntries(headers), {
            authorization: first,
            'content-encoding': 'aes128gcm',
            ttl: '14400',
            urgency: 'high',
          });
          const [head, payload, sig] = authorization
            .slice(8)
            .split(',')[0]
            .split('.');
          assert.equal(
            authorization,
            `vapid t=${[head, payload, sig].join('.')}, k=${vapid.publicKey}`
          );
          assert.equal(JSON.parse(bytes(head).toString()).alg, 'ES256');
          assert.deepEqual(JSON.parse(bytes(payload).toString()), {
            aud: new URL(endpoint).origin,
            sub: 'https://github.com/ovflowd/vespiary',
            exp: 44200,
          });
          const pub = bytes(vapid.publicKey);
          const key = createPublicKey({
            format: 'jwk',
            key: {
              kty: 'EC',
              crv: 'P-256',
              x: pub.subarray(1, 33).toString('base64url'),
              y: pub.subarray(33).toString('base64url'),
            },
          });
          assert.ok(
            verify(
              'sha256',
              Buffer.from(`${head}.${payload}`),
              { key, dsaEncoding: 'ieee-p1363' },
              bytes(sig)
            )
          );
          return new Response('private', {
            status: 302,
            headers: { location: 'https://example.test' },
          });
        },
      }
    );
    assert.equal(result.status, 302);
    assert.equal(calls, 1);
  }
  assert.equal(salts.size, 17);
  assert.equal(pairs.size, 17);
});
it('validates vendor origins and keys at enrollment and again on send', async () => {
  for (const host of [
    'updates.push.services.mozilla.com',
    'a.push.apple.com',
    'notify.windows.com',
    'a.notify.windows.com',
    'fcm.googleapis.com',
  ]) {
    assert.ok(
      subscription.safeParse({
        ...sub,
        endpoint: `https://${host}/fcm/send/abc`,
      }).success
    );
  }
  let calls = 0;
  for (const bad of [
    { auth: Buffer.alloc(15).toString('base64url') },
    {
      p256dh: Buffer.concat([Buffer.of(4), Buffer.alloc(64)]).toString(
        'base64url'
      ),
    },
    ...[
      'http://fcm.googleapis.com',
      'https://fcm.googleapis.com:8443',
      'https://a:b@fcm.googleapis.com',
      `${endpoint}#`,
      endpoint + 'a'.repeat(2048),
      ...[
        'fcm.googleapis.com.evil.test',
        'fcm.googleapis.com.',
        '127.0.0.1',
        'localhost',
        'evilpush.apple.com',
      ].map(host => `https://${host}`),
    ].map(value => ({ endpoint: value })),
  ]) {
    const input = { ...sub, ...bad };
    assert.equal(subscription.safeParse(input).success, false);
    await assert.rejects(
      sendPush(
        vapid,
        input,
        { kind: 'test', more: false },
        {
          now: 0,
          request: async () => {
            calls++;
            return new Response();
          },
        }
      )
    );
  }
  assert.equal(calls, 0);
});
