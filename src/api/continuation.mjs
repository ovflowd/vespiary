import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

import { VespiaryError } from '#core/errors.mjs';

/** @import { Auth } from './types.d.ts' */
/** @import { Clock } from '#core/types.d.ts' */

// A restart invalidates outstanding continuations. Pad the position so even
// the number of digits in a hidden id or timestamp stays private.
const key = randomBytes(32);
const TTL = 15 * 60_000;
const NONCE = 12;
const TAG = 16;
const SIZE = 112;

/**
 * @param {string | number} position - Internal exclusive boundary
 * @param {number} expires - Expiry time in milliseconds
 * @returns {Buffer} Fixed-length plaintext
 */
const paddedPosition = (position, expires) => {
  const payload = Buffer.alloc(SIZE);
  payload.writeDoubleBE(expires);
  const boundary = String(position);
  if (Buffer.byteLength(boundary) > SIZE - 8) {
    throw new RangeError('Continuation position exceeds its byte budget');
  }
  payload.write(boundary, 8);
  return payload;
};

/**
 * Authenticate the route, principal, effective projects and filters as GCM
 * associated data. None of these fields need to travel with the cursor.
 *
 * @param {Clock} clock - Daemon clock
 * @param {Auth} auth - Current caller
 * @param {readonly string[] | undefined} projects - Effective read scope
 * @param {object} selection - Feed and stable filters without page size or position
 * @returns {{ encode: (position: string | number | null) => string | null; decode: (token: string) => string; }} Encoder and decoder for this request
 */
export const continuation = (clock, auth, projects, selection) => {
  const aad = Buffer.from(
    JSON.stringify([
      selection,
      auth.via,
      auth.actor,
      auth.personId,
      auth.tokenId,
      auth.role,
      auth.scope,
      projects?.toSorted(),
    ])
  );

  /**
   * @param {string | number | null} position - Internal exclusive boundary
   * @returns {string | null} Opaque next cursor
   */
  const encode = position => {
    if (position === null) {
      return null;
    }
    const nonce = randomBytes(NONCE);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(aad);
    const payload = paddedPosition(position, clock.now() + TTL);
    return Buffer.concat([
      nonce,
      cipher.update(payload),
      cipher.final(),
      cipher.getAuthTag(),
    ]).toString('base64url');
  };

  /**
   * @param {string} token - Client cursor
   * @returns {string} Verified internal boundary
   */
  const decode = token => {
    const bytes = Buffer.from(token, 'base64url');
    if (
      bytes.length === NONCE + SIZE + TAG &&
      bytes.toString('base64url') === token
    ) {
      try {
        const decipher = createDecipheriv(
          'aes-256-gcm',
          key,
          bytes.subarray(0, NONCE)
        );
        decipher.setAAD(aad);
        decipher.setAuthTag(bytes.subarray(-TAG));
        const payload = Buffer.concat([
          decipher.update(bytes.subarray(NONCE, -TAG)),
          decipher.final(),
        ]);
        if (payload.readDoubleBE() > clock.now()) {
          return payload.toString('utf8', 8).replace(/\0+$/u, '');
        }
      } catch {
        // Treat all authentication failures alike.
      }
    }
    throw new VespiaryError(
      'E_INVALID_CONTINUATION',
      'Invalid or expired continuation'
    );
  };
  return { encode, decode };
};
