import { createCipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto';

import { z } from 'zod';

/** @import {ECDH} from 'node:crypto' */
/** @import {Secrets} from '#core/types.d.ts' */
/** @typedef {z.infer<typeof subscription>} Subscription */
/** @typedef {{kind:string,more:boolean}} Message */

const endpoint = z
  .string()
  .max(2048)
  .refine(value => {
    const url = URL.parse(value);
    if (
      !url ||
      url.protocol !== 'https:' ||
      url.port ||
      url.username ||
      url.password ||
      url.href.includes('#') ||
      url.href.length > 2048
    ) {
      return false;
    }
    const host = url.hostname;
    return (
      [
        'fcm.googleapis.com',
        'updates.push.services.mozilla.com',
        'notify.windows.com',
      ].includes(host) ||
      host.endsWith('.push.apple.com') ||
      host.endsWith('.notify.windows.com')
    );
  }, 'Use a supported HTTPS push endpoint.');
const keys = z.strictObject({
  p256dh: z
    .base64url()
    .length(87)
    .refine(value => {
      const point = Buffer.from(value, 'base64url');
      if (point.length !== 65 || point[0] !== 4) {
        return false;
      }
      try {
        const pair = createECDH('prime256v1');
        pair.generateKeys();
        pair.computeSecret(point);
        return true;
      } catch {
        return false;
      }
    }, 'Invalid P-256 point.'),
  auth: z
    .base64url()
    .length(22)
    .refine(value => Buffer.from(value, 'base64url').length === 16),
});
export const subscription = keys.extend({ endpoint });
export const checkBody = z.strictObject({ endpoint });
export const enrollBody = checkBody.extend({
  keys,
  label: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .refine(value => !value.includes('\0')),
});

/** RFC 8291 key agreement and one RFC 8188 final record.
 * @param {Subscription} sub - Browser keys
 * @param {Buffer} data - JSON bytes
 * @param {{salt:Buffer,pair:ECDH,size:number}} record - Fresh salt and
 * sender key, padded size (zero for the unpadded RFC vector)
 * @returns {Buffer} Header and authenticated ciphertext
 */
export function encrypt(sub, data, { salt, pair, size }) {
  const client = Buffer.from(sub.p256dh, 'base64url');
  const server = pair.getPublicKey();
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), client, server]);
  const ikm = hkdfSync(
    'sha256',
    pair.computeSecret(client),
    Buffer.from(sub.auth, 'base64url'),
    info,
    32
  );
  const key = hkdfSync(
    'sha256',
    Buffer.from(ikm),
    salt,
    'Content-Encoding: aes128gcm\0',
    16
  );
  const nonce = hkdfSync(
    'sha256',
    Buffer.from(ikm),
    salt,
    'Content-Encoding: nonce\0',
    12
  );
  const cipher = createCipheriv(
    'aes-128-gcm',
    Buffer.from(key),
    Buffer.from(nonce)
  );
  const plain = Buffer.alloc(size || data.length + 1);
  plain.set(data);
  plain.writeUInt8(2, data.length);
  return Buffer.concat([
    salt,
    Buffer.of(0, 0, 16, 0, 65),
    server,
    cipher.update(plain),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}

/** @type {WeakMap<Secrets['vapid'],Map<string,{until:number,value:string}>>} */
const tokens = new WeakMap();
/** Encode a JWT segment.
 * @param {object} part - Header or claims
 * @returns {string} Unpadded base64url
 */
const encode = part => Buffer.from(JSON.stringify(part)).toString('base64url');

/** Sign once per origin per hour.
 * @param {Secrets['vapid']} vapid - Installation signer
 * @param {string} aud - Endpoint origin
 * @param {number} now - Milliseconds
 * @returns {string} RFC 8292 authorization
 */
function authorization(vapid, aud, now) {
  const cache = tokens.get(vapid) ?? new Map();
  tokens.set(vapid, cache);
  const prior = cache.get(aud);
  if (prior && prior.until > now) {
    return prior.value;
  }
  for (const [origin, entry] of cache) {
    if (entry.until <= now) {
      cache.delete(origin);
    }
  }
  const claims = {
    aud,
    exp: Math.floor(now / 1000) + 43200,
    sub: 'https://github.com/ovflowd/vespiary',
  };
  const data = `${encode({ typ: 'JWT', alg: 'ES256' })}.${encode(claims)}`;
  const value = `vapid t=${data}.${vapid.sign(data)}, k=${vapid.publicKey}`;
  cache.set(aud, { value, until: now + 3600000 });
  return value;
}

/** Submit once, without following a redirect or consuming the response.
 * @param {Secrets['vapid']} vapid - Installation signer
 * @param {Subscription} sub - Opened subscription
 * @param {Message} message - Kind only
 * @param {{now:number,request?:typeof fetch}} options - Time and transport
 * @returns {Promise<{status:number,retryAfter:string|null}>} Delivery outcome
 */
export async function sendPush(vapid, sub, message, { now, request = fetch }) {
  const checked = subscription.parse(sub);
  const url = new URL(checked.endpoint);
  const pair = createECDH('prime256v1');
  pair.generateKeys();
  const body = encrypt(checked, Buffer.from(JSON.stringify(message)), {
    salt: randomBytes(16),
    pair,
    size: 128,
  });
  const response = await request(url, {
    method: 'POST',
    redirect: 'manual',
    signal: AbortSignal.timeout(10000),
    body: new Uint8Array(body),
    headers: {
      Authorization: authorization(vapid, url.origin, now),
      TTL: '14400',
      Urgency: 'high',
      'Content-Encoding': 'aes128gcm',
    },
  });
  await response.body?.cancel().catch(() => {});
  return {
    status: response.status,
    retryAfter: response.headers.get('retry-after'),
  };
}
