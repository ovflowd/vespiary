import assert from 'node:assert/strict';
import fs, {
  mkdtempDisposable,
  mkdir,
  writeFile,
  symlink,
  unlink,
  realpath,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { readNotes } from '../commands/memory.mjs';

it('refuses ancestor links, linked files and replacements before open', async t => {
  await using temp = await mkdtempDisposable(join(tmpdir(), 'notes-'));
  const root = await realpath(temp.path);
  const dir = join(root, 'notes');
  await mkdir(dir);
  const file = join(dir, 'a.md');
  await writeFile(file, 'safe');
  const notes = await readNotes(dir);
  assert.deepEqual(notes, [{ name: 'a.md', text: 'safe' }]);
  await symlink(dir, join(root, 'alias'));
  await assert.rejects(readNotes(join(root, 'alias', 'a.md')), /symlink/i);
  const link = join(dir, 'link.md');
  await symlink(file, link);
  await assert.rejects(readNotes(dir), /symlink/i);
  await unlink(link);
  const open = fs.open;
  t.mock.method(
    fs,
    'open',
    async (/** @type {string} */ path, /** @type {number} */ flags) => {
      await unlink(file);
      await symlink(join(root, 'other'), file);
      return open(path, flags);
    }
  );
  await writeFile(join(root, 'other'), 'outside');
  await assert.rejects(readNotes(file), /ELOOP|changed/);
});

it('bounds unrelated entries, depth and Markdown bytes', async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), 'notes-'));
  const root = await realpath(temp.path);
  const dir = join(root, 'many');
  await mkdir(dir);
  for (let i = 0; i < 502; i++) {
    await writeFile(join(dir, String(i)), '');
  }
  await assert.rejects(readNotes(dir), /500 entries/);
  const deep = join(root, 'deep');
  await mkdir(join(deep, 'a/'.repeat(33)), { recursive: true });
  await assert.rejects(readNotes(deep), /depth/);
  const big = join(root, 'big.md');
  await writeFile(big, 'a'.repeat(800001));
  await assert.rejects(readNotes(big), /file exceeds/);
  const batch = join(root, 'batch');
  await mkdir(batch);
  await writeFile(join(batch, 'one.md'), 'a'.repeat(500000));
  await writeFile(join(batch, 'two.md'), 'b'.repeat(300001));
  await assert.rejects(readNotes(batch), /import exceeds 800 KB/);
});
