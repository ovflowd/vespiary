import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it, mock } from 'node:test';

describe('shared files on a host without anchored directory traversal', async () => {
  const base = await mkdtemp(join(tmpdir(), 'vespiary-swap-'));
  const platform = process.platform;
  after(async () => {
    Object.defineProperty(process, 'platform', { value: platform });
    await rm(base, { recursive: true, force: true });
  });
  const directory = await import('../directory.mjs');
  // Exercise refusal even when the suite runs on Linux.
  if (directory.supportsAnchoredWalk()) {
    Object.defineProperty(process, 'platform', { value: 'win32' });
  }
  const outside = join(base, 'outside');
  await mkdir(outside);

  // Swap the parent between traversal and the caller's first leaf lookup.
  /** @type {typeof directory.pinDirectory} */
  const redirect = async (stack, path, create) => {
    const pinned = await directory.pinDirectory(stack, path, create);
    const saved = `${path}.saved`;
    await rename(path, saved);
    await symlink(outside, path);
    if (!create) {
      // Restore after open, before the traversal's disposal checks.
      stack.defer(async () => {
        await rm(path);
        await rename(saved, path);
      });
    }
    return pinned;
  };
  mock.module('../directory.mjs', {
    namedExports: { ...directory, pinDirectory: redirect },
  });
  const { verifiedFile, stageBytes } = await import('../transfer.mjs');
  const refused = { code: 'E_FORBIDDEN', message: /Linux/ };

  it('refuses a read across a temporary directory swap', async () => {
    const parent = join(base, 'share', 'folder');
    await mkdir(parent, { recursive: true });
    await writeFile(join(parent, 'file'), 'inside');
    await writeFile(join(outside, 'file'), 'secret');
    const digest = createHash('sha256').update('secret').digest('hex');
    await assert.rejects(async () => {
      await using file = await verifiedFile(join(parent, 'file'), digest);
      const contents = await file.readFile('utf8');
      assert.fail(contents);
    }, refused);
  });

  it('refuses staging before a redirected write can leave a file', async () => {
    const files = join(base, 'files');
    await mkdir(join(files, 'staging', 'puts'), { recursive: true });
    const ctx = /** @type {any} */ ({ paths: { files } });
    const before = await readdir(outside);
    try {
      await assert.rejects(stageBytes(ctx, Buffer.from('upload')), refused);
    } finally {
      const remaining = await readdir(outside);
      assert.deepEqual(remaining, before);
    }
  });
});
