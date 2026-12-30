import {
  createCipheriv,
  createDecipheriv,
  createECDH,
  createHmac,
  createPrivateKey,
  hash,
  hkdfSync,
  randomBytes,
  sign,
} from 'node:crypto';
import { mkdir, open, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { GCM_NONCE_BYTES, MASTER_KEY_BYTES } from './constants.mjs';
import { invalid, VespiaryError } from './errors.mjs';
import { isNotFound } from './file-entry.mjs';

/** @import { MasterKeySource, Sealed, Secrets } from './types.d.ts' */

const CIPHER = 'aes-256-gcm';
const SEALED_VERSION = 'v1';
const HEX_KEY = /^[0-9a-f]{64}$/i;
const BASE64_KEY = /^[A-Za-z0-9+/_-]{43}=?$/;

/** The whole authentication tag: Node.js also accepts one cut to 4 bytes. */
const TAG_BYTES = 16;

/**
 * Accepts 32 raw bytes, or 32 bytes encoded as base64/base64url/hex text.
 *
 * @param {Buffer | string} raw - The key as read from a file or variable
 * @returns {Buffer} The 32-byte key
 * @throws {VespiaryError} `E_INVALID` when it is not a 32-byte key
 */
export const parseMasterKey = raw => {
  if (Buffer.isBuffer(raw) && raw.length === MASTER_KEY_BYTES) {
    return raw;
  }

  const text = raw.toString().trim();

  /** @type {Buffer | undefined} */
  let key;

  if (HEX_KEY.test(text)) {
    key = Buffer.from(text, 'hex');
  } else if (BASE64_KEY.test(text)) {
    key = Buffer.from(text, /[-_]/.test(text) ? 'base64url' : 'base64');
  }

  if (key?.length !== MASTER_KEY_BYTES) {
    throw invalid('master key must be 32 bytes (raw, base64 or hex)');
  }

  return key;
};

/**
 * Reads the master key file.
 *
 * @param {string} file - The key file
 * @returns {Promise<Buffer | undefined>} The key, or undefined when the file
 * is missing
 */
const readKeyFile = async file => {
  try {
    const raw = await readFile(file);

    return parseMasterKey(raw);
  } catch (error) {
    if (isNotFound(error)) {
      return undefined;
    }

    throw error;
  }
};

/**
 * Creates the master key file (0600) with a fresh key.
 *
 * @param {string} file - The key file
 * @returns {Promise<Buffer | undefined>} The new key, or undefined when
 * another process created the file first
 */
const createKeyFile = async file => {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });

  const key = randomBytes(MASTER_KEY_BYTES);

  let handle;

  try {
    handle = await open(file, 'wx', 0o600);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'EEXIST') {
      return undefined;
    }

    throw error;
  }

  await using owned = handle;

  await owned.writeFile(`${key.toString('base64')}\n`);
  await owned.sync();

  return key;
};

/**
 * Loads the master key from an environment variable or a file; a missing file
 * is created (0600) with a fresh key.
 *
 * @param {MasterKeySource} source - Where the key lives
 * @param {NodeJS.ProcessEnv} [environment] - The environment to read
 * @returns {Promise<{ key: Buffer, created: boolean }>} The key, and whether
 * it was just generated
 */
export const loadMasterKey = async (source, environment = process.env) => {
  if (source.env) {
    const value = environment[source.env];

    if (!value) {
      throw invalid(`master key environment variable ${source.env} is not set`);
    }

    return { key: parseMasterKey(value), created: false };
  }

  if (!source.file) {
    throw invalid('master key source needs a file or an env variable');
  }

  const existing = await readKeyFile(source.file);

  if (existing) {
    return { key: existing, created: false };
  }

  const created = await createKeyFile(source.file);

  // Lost a race with another process creating it: use theirs.
  return created
    ? { key: created, created: true }
    : loadMasterKey(source, environment);
};

/**
 * Encrypts with AES-256-GCM and a random 96-bit nonce.
 *
 * @param {Buffer} key - The 32-byte key
 * @param {{ plaintext: string | Buffer, aad?: string }} message - What to
 * seal, and the data it is bound to
 * @returns {Sealed} The nonce, ciphertext and tag
 */
const seal = (key, { plaintext, aad }) => {
  const nonce = randomBytes(GCM_NONCE_BYTES);
  const cipher = createCipheriv(CIPHER, key, nonce);

  if (aad) {
    cipher.setAAD(Buffer.from(aad));
  }

  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);

  return { nonce, ciphertext, tag: cipher.getAuthTag() };
};

/**
 * Decrypts and authenticates a sealed value.
 *
 * @param {Buffer} key - The 32-byte key
 * @param {{ sealed: Sealed, aad?: string }} message - What to open, and the
 * data it was bound to
 * @returns {Buffer} The plaintext
 * @throws {VespiaryError} `E_INTERNAL` for a wrong key or tampered data
 */
const openSealed = (key, { sealed, aad }) => {
  try {
    if (sealed.nonce.length !== GCM_NONCE_BYTES) {
      throw new RangeError('nonce of another length');
    }

    const decipher = createDecipheriv(CIPHER, key, sealed.nonce, {
      authTagLength: TAG_BYTES,
    });

    if (aad) {
      decipher.setAAD(Buffer.from(aad));
    }

    decipher.setAuthTag(sealed.tag);

    return Buffer.concat([
      decipher.update(sealed.ciphertext),
      decipher.final(),
    ]);
  } catch (error) {
    throw new VespiaryError(
      'E_INTERNAL',
      'secret could not be decrypted (wrong master key or tampered data)',
      { cause: error }
    );
  }
};

/**
 * Serializes a sealed value as `v1.<nonce>.<ciphertext>.<tag>`.
 *
 * @param {Sealed} sealed - The sealed value
 * @returns {string} The compact form
 */
const formatSealed = ({ nonce, ciphertext, tag }) =>
  [
    SEALED_VERSION,
    ...[nonce, ciphertext, tag].map(part => part.toString('base64url')),
  ].join('.');

/**
 * Parses the compact `v1.<nonce>.<ciphertext>.<tag>` form.
 *
 * @param {string} text - The compact form
 * @returns {Sealed} The sealed value
 * @throws {VespiaryError} `E_INTERNAL` for an unknown format
 */
const parseSealed = text => {
  const [version, nonce, ciphertext, tag] = text.split('.');

  if (
    version !== SEALED_VERSION ||
    nonce === undefined ||
    ciphertext === undefined ||
    tag === undefined
  ) {
    throw new VespiaryError('E_INTERNAL', 'unknown sealed value format');
  }

  return {
    nonce: Buffer.from(nonce, 'base64url'),
    ciphertext: Buffer.from(ciphertext, 'base64url'),
    tag: Buffer.from(tag, 'base64url'),
  };
};

/**
 * Derives a value for one use from the master key, without revealing the key.
 *
 * @param {Buffer} key - The 32-byte master key
 * @param {string} use - What it is for
 * @param {number} bytes - How long it is
 * @returns {Buffer} The value
 */
const derive = (key, use, bytes) =>
  Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), use, bytes));

/**
 * All leaders sharing a master key advertise the same Web Push identity.
 * @param {Buffer} material - Installation master key
 * @returns {Secrets['vapid']} Public point and ES256 signer
 */
function vapidKey(material) {
  const order =
    0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
  const seed = derive(material, 'vespiary:web-push:1', 48);
  const scalar = (BigInt(`0x${seed.toString('hex')}`) % (order - 1n)) + 1n;
  const d = Buffer.from(scalar.toString(16).padStart(64, '0'), 'hex');
  const pair = createECDH('prime256v1');
  pair.setPrivateKey(d);
  const point = pair.getPublicKey();
  const key = createPrivateKey({
    format: 'jwk',
    key: {
      kty: 'EC',
      crv: 'P-256',
      d: d.toString('base64url'),
      x: point.subarray(1, 33).toString('base64url'),
      y: point.subarray(33).toString('base64url'),
    },
  });
  return {
    publicKey: point.toString('base64url'),
    /**
     * Sign an encoded VAPID token with a raw ES256 signature.
     * @param {string} data - JWT header and claims
     * @returns {string} Encoded signature
     */
    sign: data =>
      sign('sha256', Buffer.from(data), {
        key,
        dsaEncoding: 'ieee-p1363',
      }).toString('base64url'),
  };
}

/**
 * AES-256-GCM with a random 96-bit nonce per message. `aad` binds a
 * ciphertext to its row so it cannot be swapped.
 *
 * @param {Buffer} key - The 32-byte master key
 * @returns {Secrets} Sealing, opening and fingerprinting bound to the key
 */
export const createSecrets = key => {
  if (key.length !== MASTER_KEY_BYTES) {
    throw invalid('master key must be 32 bytes');
  }

  const material = Buffer.from(key);
  const fingerprintKey = derive(material, 'vespiary:secret-fingerprint', 32);

  return {
    vapid: vapidKey(material),
    keyId: hash('sha256', material, 'hex').slice(0, 8),
    primaryId: derive(material, 'vespiary:primary-id', 16).toString(
      'base64url'
    ),

    /**
     * A keyed digest of a value, for one use: only a holder of the master key
     * can make or check it.
     *
     * @param {string} use - What it is for
     * @param {string} value - The value
     * @returns {string} The digest, base64url
     */
    mac: (use, value) =>
      createHmac('sha256', derive(material, `vespiary:${use}`, 32))
        .update(value)
        .digest('base64url'),

    /**
     * Fingerprints a value with a key derived from the master key.
     *
     * @param {string | Buffer} value - The value to fingerprint
     * @returns {string} 8 hex characters
     */
    fingerprint: value =>
      createHmac('sha256', fingerprintKey)
        .update(value)
        .digest('hex')
        .slice(0, 8),

    /**
     * Encrypts a value with AES-256-GCM under the key, bound to `aad`.
     *
     * @param {string | Buffer} plaintext - The value to encrypt
     * @param {string} [aad] - The data the ciphertext is bound to
     * @returns {Sealed} The nonce, ciphertext and tag
     */
    seal: (plaintext, aad) => seal(material, { plaintext, aad }),

    /**
     * Decrypts a sealed value.
     *
     * @param {Sealed} sealed - The sealed value
     * @param {string} [aad] - The data it was bound to
     * @returns {Buffer} The plaintext
     */
    open: (sealed, aad) => openSealed(material, { sealed, aad }),

    /**
     * Encrypts a value into the compact string form.
     *
     * @param {string | Buffer} plaintext - The value to encrypt
     * @param {string} [aad] - The data the ciphertext is bound to
     * @returns {string} `v1.<nonce>.<ciphertext>.<tag>`
     */
    sealToString: (plaintext, aad) =>
      formatSealed(seal(material, { plaintext, aad })),

    /**
     * Decrypts a value in the compact string form.
     *
     * @param {string} text - `v1.<nonce>.<ciphertext>.<tag>`
     * @param {string} [aad] - The data it was bound to
     * @returns {Buffer} The plaintext
     */
    openString: (text, aad) =>
      openSealed(material, { sealed: parseSealed(text), aad }),
  };
};
