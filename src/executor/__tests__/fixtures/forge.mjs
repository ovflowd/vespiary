import { createHash } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';

/**
 * Makes an object id of a repository show other content, as a job that can
 * write its objects could: a loose file under that name.
 *
 * @param {string} gitDir - The repository's Git folder
 * @param {string} id - The object id
 * @param {string} type - Its type
 * @param {string} content - What it shows from then on
 * @returns {Promise<void>}
 */
export const swapLoose = async (gitDir, id, type, content) => {
  const dir = join(gitDir, 'objects', id.slice(0, 2));
  await mkdir(dir, { recursive: true });
  const body = Buffer.from(content);
  const object = Buffer.concat([Buffer.from(`${type} ${body.length}\0`), body]);
  const temporary = join(dir, 'forged');
  await writeFile(temporary, deflateSync(object));
  await rename(temporary, join(dir, id.slice(2)));
};

const BLOCK = 64 * 1024;

/**
 * @param {number} type - A pack's object type
 * @param {number} size - Its size
 * @returns {Buffer} The header of an object in a pack
 */
const packHeader = (type, size) => {
  const bytes = [(type << 4) | (size % 16)];
  for (let rest = Math.floor(size / 16); rest; rest = Math.floor(rest / 128)) {
    bytes[bytes.length - 1] |= 128;
    bytes.push(rest % 128);
  }

  return Buffer.from(bytes);
};

/**
 * @param {number} size - A number
 * @returns {Buffer} It, as a delta writes sizes
 */
const deltaSize = size => {
  const bytes = [];
  for (let rest = size; rest; rest = Math.floor(rest / 128)) {
    bytes.push((rest % 128) | (rest > 127 ? 128 : 0));
  }

  return Buffer.from(bytes);
};

/**
 * @param {Buffer[]} parts - The start of a file of Git
 * @returns {Buffer} All of it, with the hash of them at its end
 */
const sealed = parts => {
  const body = Buffer.concat(parts);

  return Buffer.concat([body, createHash('sha1').update(body).digest()]);
};

/**
 * @param {number} value - A number
 * @returns {Buffer} Its four bytes
 */
const word = value => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);

  return bytes;
};

/**
 * Puts a pack of a few bytes into a repository that makes a huge file: a delta
 * that repeats a small one. Nobody has computed the name of what it makes.
 *
 * @param {string} gitDir - The repository's Git folder
 * @param {number} blocks - How often the delta copies 64 KiB
 * @returns {Promise<string>} The name the pack's index gives the huge file
 */
export const packHuge = async (gitDir, blocks) => {
  const base = Buffer.alloc(BLOCK);
  const baseId = createHash('sha1')
    .update(`blob ${BLOCK}\0`)
    .update(base)
    .digest('hex');
  const id = 'b'.repeat(40);
  const delta = Buffer.concat([
    deltaSize(BLOCK),
    deltaSize(blocks * BLOCK),
    Buffer.alloc(blocks, 0x80),
  ]);
  const first = Buffer.concat([packHeader(3, BLOCK), deflateSync(base)]);
  const second = Buffer.concat([
    packHeader(7, delta.length),
    Buffer.from(baseId, 'hex'),
    deflateSync(delta),
  ]);
  const pack = sealed([Buffer.from('PACK'), word(2), word(2), first, second]);
  const objects = [
    { id: baseId, at: 12, data: first },
    { id, at: 12 + first.length, data: second },
  ].toSorted((a, b) => a.id.localeCompare(b.id));
  const counts = Array.from({ length: 256 }, (_, byte) =>
    word(
      objects.filter(
        object => Number.parseInt(object.id.slice(0, 2), 16) <= byte
      ).length
    )
  );
  const index = sealed([
    Buffer.from([0xff, 0x74, 0x4f, 0x63]),
    word(2),
    ...counts,
    ...objects.map(object => Buffer.from(object.id, 'hex')),
    ...objects.map(object => word(crc32(object.data))),
    ...objects.map(object => word(object.at)),
    pack.subarray(-20),
  ]);
  const file = join(gitDir, 'objects', 'pack', `pack-${'a'.repeat(40)}`);
  await writeFile(`${file}.pack`, pack);
  await writeFile(`${file}.idx`, index);

  return id;
};
