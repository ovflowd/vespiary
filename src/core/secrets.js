import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { mkdir, open, readFile } from "node:fs/promises";
import { dirname } from "node:path";

import { VespiaryError } from "./errors.js";
import { isNotFound } from "./fs.js";

const KEY_BYTES = 32;
const NONCE_BYTES = 12;

/**
 * @typedef {object} Sealed
 * @property {Buffer} nonce
 * @property {Buffer} ciphertext
 * @property {Buffer} tag
 */

/**
 * @typedef {object} Secrets
 * @property {(plaintext: string | Buffer, aad?: string) => Sealed} seal
 * @property {(sealed: Sealed, aad?: string) => Buffer} open
 * @property {(plaintext: string | Buffer, aad?: string) => string} sealToString   compact `v1.<nonce>.<ct>.<tag>`
 * @property {(text: string, aad?: string) => Buffer} openString
 * @property {string} keyId                                                       first 8 hex of sha256(key)
 * @property {(value: string | Buffer) => string} fingerprint
 *   8 hex chars that tell two values apart without revealing either: keyed with the master key, so nobody can test a
 *   guessed (or reused) secret against it offline, and it differs between instances
 */

/**
 * Accepts 32 raw bytes, or 32 bytes encoded as base64/base64url/hex text.
 * @param {Buffer | string} raw
 * @returns {Buffer}
 */
export function parseMasterKey(raw) {
  if (Buffer.isBuffer(raw) && raw.length === KEY_BYTES) return raw;
  const text = raw.toString().trim();
  /** @type {Buffer | undefined} */
  let key;
  if (/^[0-9a-f]{64}$/i.test(text)) key = Buffer.from(text, "hex");
  else if (/^[A-Za-z0-9+/_-]{43}=?$/.test(text)) key = Buffer.from(text, /[-_]/.test(text) ? "base64url" : "base64");
  if (!key || key.length !== KEY_BYTES) {
    throw new VespiaryError("E_INVALID", "master key must be 32 bytes (raw, base64 or hex)");
  }
  return key;
}

/**
 * Loads the master key from an environment variable or a file; a missing file is created (0600) with a fresh key.
 * @param {{ file?: string | null, env?: string | null }} source
 * @param {NodeJS.ProcessEnv} [environment]
 * @returns {Promise<{ key: Buffer, created: boolean }>}
 */
export async function loadMasterKey(source, environment = process.env) {
  if (source.env) {
    const value = environment[source.env];
    if (!value) throw new VespiaryError("E_INVALID", `master key environment variable ${source.env} is not set`);
    return { key: parseMasterKey(value), created: false };
  }
  if (!source.file) throw new VespiaryError("E_INVALID", "master key source needs a file or an env variable");
  try {
    const raw = await readFile(source.file);
    return { key: parseMasterKey(raw), created: false };
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
  await mkdir(dirname(source.file), { recursive: true, mode: 0o700 });
  const key = randomBytes(KEY_BYTES);
  let handle;
  try {
    handle = await open(source.file, "wx", 0o600);
  } catch (error) {
    // Lost a race with another process creating it: use theirs.
    if (/** @type {NodeJS.ErrnoException} */ (error).code === "EEXIST") return loadMasterKey(source, environment);
    throw error;
  }
  try {
    await handle.writeFile(`${key.toString("base64")}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  return { key, created: true };
}

/**
 * AES-256-GCM with a random 96-bit nonce per message. `aad` binds a ciphertext to its row so it cannot be swapped.
 * @param {Buffer} key
 * @returns {Secrets}
 */
export function createSecrets(key) {
  if (key.length !== KEY_BYTES) throw new VespiaryError("E_INVALID", "master key must be 32 bytes");
  const material = Buffer.from(key);

  /** @type {Secrets['seal']} */
  const seal = (plaintext, aad) => {
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv("aes-256-gcm", material, nonce);
    if (aad) cipher.setAAD(Buffer.from(aad));
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return { nonce, ciphertext, tag: cipher.getAuthTag() };
  };

  /** @type {Secrets['open']} */
  const openSealed = (sealed, aad) => {
    const decipher = createDecipheriv("aes-256-gcm", material, sealed.nonce);
    if (aad) decipher.setAAD(Buffer.from(aad));
    decipher.setAuthTag(sealed.tag);
    try {
      return Buffer.concat([decipher.update(sealed.ciphertext), decipher.final()]);
    } catch (error) {
      throw new VespiaryError("E_INTERNAL", "secret could not be decrypted (wrong master key or tampered data)", {
        cause: error,
      });
    }
  };

  const fingerprintKey = Buffer.from(hkdfSync("sha256", material, Buffer.alloc(0), "vespiary:secret-fingerprint", 32));

  return {
    keyId: createHash("sha256").update(material).digest("hex").slice(0, 8),
    fingerprint: (value) => createHmac("sha256", fingerprintKey).update(value).digest("hex").slice(0, 8),
    seal,
    open: openSealed,
    sealToString(plaintext, aad) {
      const { nonce, ciphertext, tag } = seal(plaintext, aad);
      return ["v1", nonce, ciphertext, tag]
        .map((part) => (typeof part === "string" ? part : part.toString("base64url")))
        .join(".");
    },
    openString(text, aad) {
      const [version, nonce, ciphertext, tag] = text.split(".");
      if (version !== "v1" || nonce === undefined || ciphertext === undefined || tag === undefined) {
        throw new VespiaryError("E_INTERNAL", "unknown sealed value format");
      }
      return openSealed(
        {
          nonce: Buffer.from(nonce, "base64url"),
          ciphertext: Buffer.from(ciphertext, "base64url"),
          tag: Buffer.from(tag, "base64url"),
        },
        aad,
      );
    },
  };
}
