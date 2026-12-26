import assert from 'node:assert/strict';
import {
  appendFile,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';

import { writeFileAtomic, writeJsonAtomic } from '../atomic-write.mjs';
import { pathExists } from '../file-entry.mjs';
import { readFrom } from '../file-follow.mjs';
import { readTail, readTailOrGzipped } from '../file-tail.mjs';
import { readJson } from '../fs.mjs';

/** @import { FileHandle, FileReadResult } from 'node:fs/promises' */

const dir = await mkdtemp(join(tmpdir(), 'vespiary-fs-'));
after(() => rm(dir, { recursive: true, force: true }));

describe('fs helpers', () => {
  it('writes atomically with the requested mode and leaves no temp files', async () => {
    const file = join(dir, 'a', 'status.json');
    await writeJsonAtomic(file, { ok: true });
    await writeFileAtomic(file, 'second', { mode: 0o640 });
    const text = await readFile(file, 'utf8');
    assert.equal(text, 'second');
    const info = await stat(file);
    assert.equal(info.mode & 0o777, 0o640);
    const entries = await readdir(join(dir, 'a'));
    assert.deepEqual(entries, ['status.json']);
  });

  it('reads json with a fallback for missing files', async () => {
    const file = join(dir, 'x.json');
    await writeJsonAtomic(file, { a: 1 });
    const value = await readJson(file, null);
    assert.deepEqual(value, { a: 1 });
    const missing = await readJson(join(dir, 'nope.json'), 'fallback');
    assert.equal(missing, 'fallback');
    const exists = await pathExists(file);
    assert.equal(exists, true);
  });

  it('returns the last lines of a file', async () => {
    const file = join(dir, 'log.txt');
    await writeFile(file, 'one\ntwo\nthree\nfour\n');
    const tail = await readTail(file, 2);
    assert.equal(tail.text, 'three\nfour\n');
    const all = await readTail(file, 0);
    assert.equal(all.text, 'one\ntwo\nthree\nfour\n');
    const missing = await readTail(join(dir, 'none'), 5);
    assert.deepEqual(missing, { text: '', size: 0 });
  });

  it('keeps a first line that starts exactly at the byte cap', async () => {
    for (const archived of [false, true]) {
      const file = join(dir, `boundary-${archived}.log`);
      const text = 'one\ntwo\nthree\n';
      await writeFile(
        archived ? `${file}.gz` : file,
        archived ? gzipSync(text) : text
      );
      const aligned = await readTailOrGzipped(file, 0, { maxBytes: 10 });
      const inside = await readTailOrGzipped(file, 0, { maxBytes: 9 });
      assert.equal(aligned.text, 'two\nthree\n');
      assert.equal(inside.text, 'three\n');
    }
  });

  it('returns only the bytes read when the file shrinks after stat', async ({
    mock,
  }) => {
    const file = join(dir, 'short.log');
    await writeFile(file, 'one\ntwo\n');
    await using handle = await open(file, 'r+');
    const originalRead = handle.read;
    mock.method(
      Object.getPrototypeOf(handle),
      'read',
      /**
       * @this {FileHandle}
       * @param {Buffer} buffer
       * @param {number} offset
       * @param {number} length
       * @param {number} position
       * @returns {Promise<FileReadResult<NodeJS.ArrayBufferView>>}
       */
      async function (buffer, offset, length, position) {
        await handle.truncate(4);
        const result = await originalRead.call(this, {
          buffer,
          offset,
          length,
          position,
        });
        return result;
      }
    );

    const tail = await readTail(file, 0, { follow: true });
    assert.deepEqual(tail, { text: 'one\n', size: 4 });
  });

  it('stitches byte pages over UTF-8 boundaries in plain and archived logs', async () => {
    const original = 'first\n\n€1234';
    for (const archived of [false, true]) {
      const path = join(dir, archived ? 'archive' : 'current');
      await writeFile(
        archived ? `${path}.gz` : path,
        archived ? gzipSync(original) : original
      );
      let before = Number.MAX_SAFE_INTEGER;
      let text = '';
      while (before) {
        const page = await readTailOrGzipped(path, 1, { maxBytes: 5, before });
        assert.ok((page.next ?? before) < before);
        before = page.next ?? 0;
        text = page.text + text;
      }
      assert.equal(text, original);
    }
  });
  it('falls back to the gzipped copy the janitor leaves', async () => {
    const file = join(dir, 'output.jsonl');
    await writeFile(`${file}.gz`, gzipSync('one\ntwo\nthree\n'));
    const tail = await readTailOrGzipped(file, 2);
    assert.deepEqual(tail, { text: 'two\nthree\n', size: 14 });
    await writeFile(file, 'plain\n');
    const plain = await readTailOrGzipped(file, 2);
    assert.equal(plain.text, 'plain\n');
    const missing = await readTailOrGzipped(join(dir, 'none.log'), 5);
    assert.deepEqual(missing, { text: '', size: 0 });
  });

  it('preserves partial records only in follow mode, including at a byte cap', async () => {
    const file = join(dir, 'partial.jsonl');
    await writeFile(file, 'old\nfirst');
    const raw = await readTail(file, 1);
    const live = await readTail(file, 1, { follow: true });
    assert.equal(raw.text, 'first\n');
    assert.equal(live.text, 'first');
    await appendFile(file, '123éend');
    const capped = await readFrom(file, live.size, { maxBytes: 4 });
    assert.equal(capped.text, '123');
    const tiny = await readFrom(file, capped.offset, { maxBytes: 1 });
    assert.deepEqual(tiny, { text: 'é', offset: capped.offset + 2 });
    const final = await readFrom(file, capped.offset, { final: true });
    assert.equal(final.text, 'éend');
  });

  it('flushes a truncated four-byte character even with a one-byte cap', async () => {
    const file = join(dir, 'truncated.txt');
    await writeFile(file, Buffer.from('😀').subarray(0, 3));
    const live = await readFrom(file, 0, { maxBytes: 1 });
    assert.deepEqual(live, { text: '', offset: 0 });
    const final = await readFrom(file, 0, { maxBytes: 1, final: true });
    assert.deepEqual(final, { text: '\ufffd', offset: 3 });
  });

  it('reads only complete appended lines from an offset', async () => {
    const file = join(dir, 'stream.jsonl');
    await writeFile(file, 'a\nb');
    const first = await readFrom(file, 0);
    assert.deepEqual(first, { text: 'a\n', offset: 2 });
    await appendFile(file, 'c\nd\n');
    const second = await readFrom(file, first.offset);
    assert.deepEqual(second, { text: 'bc\nd\n', offset: 7 });
    const none = await readFrom(file, second.offset);
    assert.equal(none.text, '');
  });

  it('reads nothing through a symlink, which an agent may plant in its job directory', async () => {
    const secret = join(dir, 'secret.key');
    await writeFile(secret, 'secret\n');
    const link = join(dir, 'linked.jsonl');
    await symlink(secret, link);
    const tail = await readTail(link, 5);
    assert.deepEqual(tail, { text: '', size: 0 });
    const from = await readFrom(link, 0);
    assert.deepEqual(from, { text: '', offset: 0 });
    const dangling = join(dir, 'dangling.jsonl');
    await symlink(join(dir, 'missing'), dangling);
    await symlink(secret, `${dangling}.gz`);
    const viaGz = await readTailOrGzipped(dangling, 5);
    assert.deepEqual(viaGz, { text: '', size: 0 });
  });
});
