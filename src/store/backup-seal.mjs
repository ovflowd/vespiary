/**
 * The format of an encrypted backup: a clear header, then AES-256-GCM in
 * chunks. Each chunk's nonce holds its number and whether it is the last, so a
 * file that was cut, reordered or added to does not open, and every chunk
 * authenticates the header.
 *
 * `"VSPBAK1\n" | u32 length | header JSON | (ciphertext, 16 byte tag)*`
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import { open, rm } from 'node:fs/promises';

import { invalid } from '#core/errors.mjs';

/** @import { Hash } from 'node:crypto' */
/** @import { FileHandle } from 'node:fs/promises' */
/** @import { BackupHeader } from './types.d.ts' */

const MAGIC = Buffer.from('VSPBAK1\n');

/** What a plain SQLite file, such as a backup from 0.2.x, begins with. */
const SQLITE_MAGIC = Buffer.from('SQLite format 3\0');

export const CHUNK_BYTES = 64 * 1024;
const TAG_BYTES = 16;
const PREFIX_BYTES = MAGIC.length + 4;
const HEADER_LIMIT = 4096;

/**
 * @param {Buffer} key - The backup key
 * @returns {string} What a header calls it
 */
export const keyId = key =>
  createHash('sha256')
    .update('vespiary backup key id')
    .update(key)
    .digest('hex')
    .slice(0, 16);

/** @returns {Error} What every file that does not verify answers */
const refused = () =>
  invalid(
    'the backup is refused: it was changed, cut short or added to, or it is damaged'
  );

/**
 * A key of its own for each file, so no nonce is used twice under one key.
 *
 * @param {Buffer} key - The backup key
 * @param {string} salt - The file's salt, in hex
 * @returns {Buffer} The file's key
 */
const fileKey = (key, salt) =>
  Buffer.from(
    hkdfSync('sha256', key, Buffer.from(salt, 'hex'), 'vespiary backup v1', 32)
  );

/**
 * @param {number} index - The chunk's number
 * @param {boolean} last - Whether it ends the file
 * @returns {Buffer} Its nonce
 */
const nonceOf = (index, last) => {
  const nonce = Buffer.alloc(12);
  nonce.writeBigUInt64BE(BigInt(index), 3);
  nonce[11] = last ? 1 : 0;

  return nonce;
};

/**
 * Reads until the buffer is full or the file ends.
 *
 * @param {FileHandle} handle - The file
 * @param {Buffer} buffer - Where the bytes go
 * @param {number} position - Where to read from
 * @returns {Promise<Buffer>} What was read
 */
const readAt = async (handle, buffer, position) => {
  let length = 0;

  while (length < buffer.length) {
    const { bytesRead } = await handle.read(
      buffer,
      length,
      buffer.length - length,
      position + length
    );

    if (bytesRead === 0) {
      break;
    }

    length += bytesRead;
  }

  return buffer.subarray(0, length);
};

/**
 * @param {FileHandle} handle - The new file
 * @param {Hash} hash - Of all that is written
 * @param {Buffer[]} parts - What to add
 * @returns {Promise<number>} How many bytes
 */
const append = async (handle, hash, parts) => {
  const data = Buffer.concat(parts);
  hash.update(data);
  await handle.writeFile(data);

  return data.length;
};

/**
 * Encrypts a file into a new owner-only file.
 *
 * @param {string} source - The plain file
 * @param {string} dest - The backup, which must not exist
 * @param {{ key: Buffer, at: number, version: string }} about - The key, the
 * time and the version of Vespiary
 * @returns {Promise<{ size: number, sha256: string }>} What was written
 */
export const sealFile = async (source, dest, { key, at, version }) => {
  await using input = await open(source, 'r');
  const { size: total } = await input.stat();
  await using output = await open(dest, 'wx', 0o600);
  const salt = randomBytes(32).toString('hex');
  const json = Buffer.from(
    JSON.stringify({ format: 1, keyId: keyId(key), salt, at, version })
  );
  const length = Buffer.alloc(4);
  length.writeUInt32BE(json.length);
  const header = Buffer.concat([MAGIC, length, json]);
  const secret = fileKey(key, salt);
  const hash = createHash('sha256');
  const buffer = Buffer.alloc(CHUNK_BYTES);
  let size = await append(output, hash, [header]);

  for (let index = 0, offset = 0, last = false; !last; index += 1) {
    const plain = await readAt(input, buffer, offset);
    offset += plain.length;
    last = offset >= total || plain.length < CHUNK_BYTES;
    const cipher = createCipheriv('aes-256-gcm', secret, nonceOf(index, last));
    cipher.setAAD(header);
    const sealed = cipher.update(plain);
    cipher.final();
    const written = await append(output, hash, [sealed, cipher.getAuthTag()]);
    size += written;
  }

  await output.sync();

  return { size, sha256: hash.digest('hex') };
};

/**
 * The header of an open backup. Nothing of it can be trusted until the chunks
 * opened with it.
 *
 * @param {FileHandle} handle - The file
 * @returns {Promise<{ header: BackupHeader, bytes: Buffer } | null>} It, or
 * null when this is no encrypted backup
 */
const headerOf = async handle => {
  const start = await readAt(handle, Buffer.alloc(PREFIX_BYTES), 0);

  if (
    start.length < PREFIX_BYTES ||
    !start.subarray(0, MAGIC.length).equals(MAGIC)
  ) {
    return null;
  }

  const length = start.readUInt32BE(MAGIC.length);

  if (length > HEADER_LIMIT) {
    return null;
  }

  const json = await readAt(handle, Buffer.alloc(length), PREFIX_BYTES);

  try {
    const header = JSON.parse(json.toString());
    const whole =
      header.format === 1 &&
      /^[0-9a-f]{16}$/.test(header.keyId) &&
      /^[0-9a-f]{64}$/.test(header.salt) &&
      Number.isSafeInteger(header.at) &&
      typeof header.version === 'string';

    return whole ? { header, bytes: Buffer.concat([start, json]) } : null;
  } catch {
    return null;
  }
};

/**
 * What a file is, by how it begins.
 *
 * @param {string} path - The file
 * @returns {Promise<{ header: BackupHeader | null, plain: boolean }>} Its
 * header when encrypted, or whether it is a plain SQLite database
 */
export const inspectBackup = async path => {
  await using handle = await open(path, 'r');
  const found = await headerOf(handle);
  const start = await readAt(handle, Buffer.alloc(SQLITE_MAGIC.length), 0);

  return {
    header: found?.header ?? null,
    plain: start.equals(SQLITE_MAGIC),
  };
};

/**
 * Verifies every chunk of an open backup.
 *
 * @param {FileHandle} input - The backup
 * @param {Buffer} key - Its key
 * @param {((plain: Buffer) => Promise<unknown>) | null} write - Takes the
 * plain bytes of each chunk that verified
 * @returns {Promise<{ header: BackupHeader, sha256: string }>} Its header and
 * the SHA-256 of the file as read
 */
const verify = async (input, key, write) => {
  const found = await headerOf(input);

  if (!found) {
    throw invalid('this is not an encrypted backup of Vespiary');
  }

  const { header, bytes } = found;

  if (header.keyId !== keyId(key)) {
    throw invalid(
      `this backup was made with another key (id ${header.keyId}), not the one with id ${keyId(key)}`
    );
  }

  const { size } = await input.stat();
  const secret = fileKey(key, header.salt);
  const hash = createHash('sha256').update(bytes);
  const buffer = Buffer.alloc(CHUNK_BYTES + TAG_BYTES);

  for (let index = 0, offset = bytes.length, last = false; !last; index += 1) {
    const chunk = await readAt(input, buffer, offset);
    offset += chunk.length;
    last = offset >= size || chunk.length < buffer.length;

    if (chunk.length < TAG_BYTES) {
      throw refused();
    }

    hash.update(chunk);
    const decipher = createDecipheriv(
      'aes-256-gcm',
      secret,
      nonceOf(index, last),
      { authTagLength: TAG_BYTES }
    );
    decipher.setAAD(bytes);
    decipher.setAuthTag(chunk.subarray(-TAG_BYTES));
    const plain = decipher.update(chunk.subarray(0, -TAG_BYTES));

    try {
      decipher.final();
    } catch {
      throw refused();
    }

    await write?.(plain);
  }

  return { header, sha256: hash.digest('hex') };
};

/**
 * Verifies a whole backup, and writes its plain bytes to a new owner-only file
 * when one is named. A file that fails leaves nothing there.
 *
 * @param {string} source - The backup
 * @param {{ key: Buffer, dest?: string }} options - Its key, and where the
 * plain file goes, in a folder that only the daemon's user reads
 * @returns {Promise<{ header: BackupHeader, sha256: string }>} Its header and
 * SHA-256
 */
export const openSealedFile = async (source, { key, dest }) => {
  await using input = await open(source, 'r');

  if (dest === undefined) {
    const found = await verify(input, key, null);

    return found;
  }

  await using output = await open(dest, 'wx', 0o600);

  try {
    const found = await verify(input, key, plain => output.writeFile(plain));
    await output.sync();

    return found;
  } catch (error) {
    await rm(dest, { force: true });

    throw error;
  }
};
