/**
 * Finds the files of a repository that a machine left empty or cut off when it
 * stopped: loose objects, packs and refs. Jobs can write a clone, so no link in
 * it is followed.
 */
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createInflate } from 'node:zlib';

import { isNotFound, openNoFollow } from '#core/file-entry.mjs';

import { sortingText } from './git-said.mjs';
import { openFolder } from './tracking-refs.mjs';

/** @import { Hash } from 'node:crypto' */
/** @import { Dirent } from 'node:fs' */
/** @import { FileHandle } from 'node:fs/promises' */

/** What Git says when a file of a repository is empty, cut off or damaged. */
const DAMAGE =
  /object file .+ is empty|loose object [0-9a-f]+ .+ is corrupt|unable to unpack [0-9a-f]+|unable to read (?:sha1 file|tree)|inflate: data stream error|too short to be a packfile|does not match index|index file .+ is too small|is not a GIT packfile|ignoring broken ref|reference broken|(?:missing|bad) object [0-9a-f]+ for refs\/|bad object refs\/|(?:unterminated|unexpected) line in .*packed-refs/;

const FANOUT = /^[0-9a-f]{2}$/;
const LOOSE = /^(?:[0-9a-f]{38}|[0-9a-f]{62})$/;
/** Files of a pack that end in the checksum of all before it. */
const PACKED =
  /^(.+-([0-9a-f]{40}|[0-9a-f]{64}))\.(pack|idx|rev|mtimes|bitmap)$/;
const REF = /^(?:[0-9a-f]{40}|[0-9a-f]{64}|ref: refs\/[^\n]+)\n?$/;
const REF_MAX_BYTES = 4096;

/**
 * @typedef {object} Damaged
 * @property {string} path - The file, from the Git folder
 * @property {string} at - Where to reach it while `found` runs
 */

/**
 * @param {unknown} error - Why a Git command failed
 * @returns {boolean} Whether a damaged repository can be the reason
 */
export const isDamage = error => DAMAGE.test(sortingText(error));

/**
 * @param {string} path - What may be a file
 * @param {(file: { handle: FileHandle, size: number }) => Promise<boolean>} check - Reads it
 * @returns {Promise<boolean>} Its answer. True for what is no file of ours
 */
const soundFile = async (path, check) => {
  let opened;
  try {
    opened = await openNoFollow(path, 'file');
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'EACCES') {
      return true;
    }
    throw error;
  }
  if (!opened) {
    return true;
  }
  await using handle = opened.handle;
  const sound = await check({ handle, size: opened.size });

  return sound;
};

/**
 * @param {AsyncIterable<Buffer>} source - Bytes
 * @param {Hash} digest - What takes them
 */
const feed = async (source, digest) => {
  for await (const chunk of source) {
    digest.update(chunk);
  }
};

/**
 * @param {string} path - A loose object
 * @param {string} id - Its name, which is the hash of what it holds
 * @param {boolean} deep - Read it, instead of looking at its size alone
 * @returns {Promise<boolean>} Whether it holds that
 */
const soundObject = (path, id, deep) =>
  soundFile(path, async ({ handle, size }) => {
    if (size === 0 || !deep) {
      return size > 0;
    }
    const digest = createHash(id.length === 40 ? 'sha1' : 'sha256');
    try {
      await pipeline(handle.createReadStream(), createInflate(), source =>
        feed(source, digest)
      );
    } catch (error) {
      const { code } = /** @type {NodeJS.ErrnoException} */ (error);
      if (code?.startsWith('Z_')) {
        return false;
      }
      throw error;
    }

    return digest.digest('hex') === id;
  });

/**
 * @param {string} path - A file of a pack
 * @param {number} bytes - How long its checksum is
 * @param {boolean} deep - Check the sum, instead of the size alone
 * @returns {Promise<boolean>} Whether it is whole
 */
const soundPack = (path, bytes, deep) =>
  soundFile(path, async ({ handle, size }) => {
    if (size <= bytes || !deep) {
      return size > bytes;
    }
    const sum = Buffer.alloc(bytes);
    await handle.read(sum, 0, bytes, size - bytes);
    const digest = createHash(bytes === 20 ? 'sha1' : 'sha256');
    // The stream closes the file once it has read up to the checksum.
    const body = handle.createReadStream({ end: size - bytes - 1 });
    await feed(body, digest);

    return digest.digest().equals(sum);
  });

/** @param {string} path - A ref in a file of its own
 * @returns {Promise<boolean>} Whether it names a commit or another ref */
const soundRef = path =>
  soundFile(path, async ({ handle, size }) => {
    if (size > REF_MAX_BYTES) {
      return false;
    }
    const text = await handle.readFile('latin1');

    return REF.test(text);
  });

/**
 * @param {string} parent - A folder that is open
 * @param {string} name - A folder in it
 * @param {(dir: string, entries: Dirent[]) => Promise<void>} work - What to do while it stays open
 */
const inFolder = async (parent, name, work) => {
  await using stack = new AsyncDisposableStack();
  const dir = await openFolder(stack, join(parent, name));
  if (!dir) {
    return;
  }
  const entries = await readdir(dir, { withFileTypes: true }).catch(error => {
    if (error.code !== 'EACCES' && !isNotFound(error)) {
      throw error;
    }
    return [];
  });
  await work(dir, entries);
};

/**
 * @typedef {object} Scan
 * @property {(file: Damaged) => unknown} found - Gets each damaged file
 * @property {boolean} deep - Read every file, instead of sizes and refs alone
 */

/**
 * @param {string} objects - The objects folder, which is open
 * @param {Dirent[]} fanout - What is in it
 * @param {Scan} scan - What to do
 */
const looseObjects = async (objects, fanout, { found, deep }) => {
  for (const { name: start } of fanout.filter(e => FANOUT.test(e.name))) {
    await inFolder(objects, start, async (dir, files) => {
      for (const { name } of files.filter(e => LOOSE.test(e.name))) {
        const at = join(dir, name);
        const sound = await soundObject(at, `${start}${name}`, deep);
        if (!sound) {
          await found({ path: `objects/${start}/${name}`, at });
        }
      }
    });
  }
};

/**
 * A pack without its data or its index takes its other files with it.
 *
 * @param {string} objects - The objects folder
 * @param {Scan} scan - What to do
 * @returns {Promise<void>} Once every pack is checked
 */
const packs = (objects, { found, deep }) =>
  inFolder(objects, 'pack', async (dir, files) => {
    const names = files
      .map(entry => entry.name)
      .filter(name => !name.startsWith('.'));
    /** @type {Set<string>} */
    const bad = new Set();
    for (const name of names) {
      const [, stem, sum, kind] = PACKED.exec(name) ?? [];
      if (!stem) {
        continue;
      }
      const sound = await soundPack(join(dir, name), sum.length / 2, deep);
      if (!sound) {
        bad.add(kind === 'pack' || kind === 'idx' ? `${stem}.` : name);
      }
    }
    if (bad.size === 0) {
      return;
    }
    // The index over all packs names what is in the ones that go.
    const gone = names.filter(
      name =>
        name === 'multi-pack-index' ||
        [...bad].some(start => name.startsWith(start))
    );
    for (const name of gone) {
      await found({ path: `objects/pack/${name}`, at: join(dir, name) });
    }
  });

/** @param {string} name - A file below `refs`
 * @returns {boolean} Whether Git reads it as a ref */
const isRefName = name => !name.startsWith('.') && !name.endsWith('.lock');

/**
 * @param {string} parent - A folder that is open
 * @param {string} name - A folder of refs in it
 * @param {{ prefix: string, found: Scan['found'] }} to - Its name from the Git
 * folder, and what gets each broken ref
 * @returns {Promise<void>} Once every ref below it is checked
 */
const looseRefs = (parent, name, { prefix, found }) =>
  inFolder(parent, name, async (dir, entries) => {
    for (const entry of entries) {
      const path = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        await looseRefs(dir, entry.name, { prefix: path, found });
      } else if (entry.isFile() && isRefName(entry.name)) {
        const at = join(dir, entry.name);
        const sound = await soundRef(at);
        if (!sound) {
          await found({ path, at });
        }
      }
    }
  });

/**
 * @param {string} gitDir - The Git folder of a clone
 * @param {Scan['found']} found - Gets each damaged file
 * @param {boolean} [deep] - Read every file, which takes as long as the clone
 * is large
 * @returns {Promise<void>} Once every file is checked
 */
export const scanClone = (gitDir, found, deep = false) =>
  inFolder(gitDir, '.', async (root, entries) => {
    await inFolder(root, 'objects', async (objects, fanout) => {
      await looseObjects(objects, fanout, { found, deep });
      await packs(objects, { found, deep });
    });
    // With reftable, `refs` holds only a note for older versions of Git.
    if (!entries.some(entry => entry.name === 'reftable')) {
      await looseRefs(root, 'refs', { prefix: 'refs', found });
    }
  });

/**
 * @param {string} path - A pack or its index
 * @param {number} from - Where to read, counted back from the end
 * @param {number} bytes - How much
 * @returns {Promise<Buffer | null>} It, shorter than asked for a file that is
 * cut off, or null without such a file
 */
const tail = async (path, from, bytes) => {
  let opened;
  try {
    opened = await openNoFollow(path, 'file');
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'EACCES') {
      return null;
    }
    throw error;
  }
  if (!opened) {
    return null;
  }
  await using handle = opened.handle;
  if (opened.size < from) {
    return Buffer.alloc(0);
  }
  const read = Buffer.alloc(bytes);
  await handle.read(read, 0, bytes, opened.size - from);

  return read;
};

/**
 * @param {string} dir - The pack folder, which is open
 * @param {Dirent[]} files - What is in it
 * @returns {Promise<void>} Once every pack is compared
 * @throws {Error} What Git would say of one that does not match
 */
const matching = async (dir, files) => {
  for (const { name } of files) {
    const [, stem, sum, kind] = PACKED.exec(name) ?? [];
    if (kind !== 'idx') {
      continue;
    }
    const bytes = sum.length / 2;
    // A pack ends in its checksum, which its index repeats before its own.
    const noted = await tail(join(dir, name), bytes * 2, bytes);
    const held = await tail(join(dir, `${stem}.pack`), bytes, bytes);
    if (noted && held && !held.equals(noted)) {
      throw new Error(`packfile ${stem}.pack does not match index`);
    }
  }
};

/**
 * A pack that was cut off can stay unread until something needs an object in
 * it, in an agent's sandbox too: older versions of Git finish a fetch without.
 * This costs two short reads for each pack.
 *
 * @param {string} gitDir - The Git folder of a clone
 * @returns {Promise<void>} Once every pack matches its index
 */
export const assertPacksMatch = gitDir =>
  inFolder(gitDir, 'objects', objects => inFolder(objects, 'pack', matching));

/**
 * A job need not read what is damaged, so nothing would repair it. This reads
 * what `doctor` reads too: sizes and refs, and no file's content.
 *
 * @param {string} gitDir - The Git folder of a clone
 * @returns {Promise<void>} Once no file is empty or cut off
 * @throws {Error} What Git would say of the first that is
 */
export const assertWhole = async gitDir => {
  await assertPacksMatch(gitDir);
  await scanClone(gitDir, ({ path }) => {
    // Jobs choose names, and `isDamage` misses one with a line break in it.
    throw new Error('object file or ref is empty or broken', { cause: path });
  });
};
