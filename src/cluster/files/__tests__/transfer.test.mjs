import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmod,
  symlink,
  readFile,
  rename,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { FILE_CHUNK_BYTES, MAX_FILE_BYTES } from '../constants.mjs';
import { pinDirectory, supportsAnchoredWalk } from '../directory.mjs';
import {
  stageBytes,
  verifiedFile,
  keepStaged,
  queuedFile,
  fetchFile,
  stageSource,
} from '../transfer.mjs';

/**
 * A node that claims a file of `claimed` bytes and streams `chunk` bytes
 * per read, forever unless `total` is reached.
 *
 * @param {{ claimed: number, maxFileBytes?: number, total?: number }} given
 * - What it claims and sends
 * @returns {{ ask: any, reads: () => number }} How to ask it
 */
const lyingNode = ({ claimed, maxFileBytes = MAX_FILE_BYTES, total }) => {
  let reads = 0;
  const data = Buffer.alloc(FILE_CHUNK_BYTES, 7).toString('base64');

  return {
    reads: () => reads,
    ask: async (/** @type {string} */ op, /** @type {any} */ params) => {
      if (op === 'files.stat') {
        return {
          root: params.root,
          path: params.path,
          mode: 'outbox',
          type: 'file',
          size: claimed,
          mtime: 0,
          maxFileBytes,
          sha256: 'a'.repeat(64),
        };
      }

      reads += 1;

      return {
        data,
        size: FILE_CHUNK_BYTES,
        eof: total !== undefined && params.offset + FILE_CHUNK_BYTES >= total,
      };
    },
  };
};

describe('node file transfer', () => {
  /** @type {string} */
  let dir;
  /** @type {any} */
  let ctx;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'vespiary-transfer-'));
    ctx = { paths: { files: join(dir, 'files') }, clock: { now: () => 1 } };
    await mkdir(ctx.paths.files, { recursive: true });
  });

  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  if (process.platform === 'linux') {
    it('reaches job scratch through a search-only home', async () => {
      const home = join(dir, 'vespiary');
      const scratch = join(home, 'jobs', 'example', 'scratch');
      await mkdir(scratch, { recursive: true });
      await chmod(home, 0o100);
      try {
        await using stack = new AsyncDisposableStack();
        const pinned = await pinDirectory(stack, scratch);
        await writeFile(join(pinned, 'probe'), 'ok');
        const text = await readFile(join(scratch, 'probe'), 'utf8');
        assert.equal(text, 'ok');
      } finally {
        await chmod(home, 0o700);
      }
    });
  }

  it('refuses a file larger than either limit before reading any of it', async () => {
    for (const node of [
      lyingNode({ claimed: 1e15 }),
      lyingNode({ claimed: 2048, maxFileBytes: 1024 }),
    ]) {
      await assert.rejects(
        fetchFile(
          ctx,
          { nodeId: 'n1', ask: node.ask },
          { root: 'outbox', path: 'big' }
        ),
        /too large to fetch/
      );
      assert.equal(node.reads(), 0);
    }
  });

  it('stops a node that streams past the size it claimed, writing no more than that', async () => {
    const node = lyingNode({ claimed: FILE_CHUNK_BYTES + 1 });

    await assert.rejects(
      fetchFile(
        ctx,
        { nodeId: 'n2', ask: node.ask },
        { root: 'outbox', path: 'x' }
      ),
      supportsAnchoredWalk() ? /grew/ : { code: 'E_FORBIDDEN' }
    );
    if (!supportsAnchoredWalk()) {
      assert.equal(node.reads(), 0);
      const entries = await readdir(ctx.paths.files);
      assert.deepEqual(entries, []);
      return;
    }
    assert.equal(node.reads(), 2);
    const kept = await readdir(join(ctx.paths.files, 'nodes', 'n2'));
    assert.deepEqual(kept, []);
  });

  it('pins the verified bytes and refuses linked staging and queue destinations', async () => {
    const bytes = Buffer.from('approved');
    if (!supportsAnchoredWalk()) {
      await assert.rejects(stageBytes(ctx, bytes), { code: 'E_FORBIDDEN' });
      const entries = await readdir(ctx.paths.files);
      assert.deepEqual(entries, []);
      return;
    }
    const { sha256 } = await stageBytes(ctx, bytes);
    const path = join(ctx.paths.files, 'staging', 'puts', sha256);
    const victim = join(dir, 'private');
    await writeFile(victim, 'private');
    await using handle = await verifiedFile(path, sha256);
    await rename(path, `${path}.original`);
    await symlink(victim, path);
    const actual = await handle.readFile();
    assert.deepEqual(actual, bytes);
    await assert.rejects(stageBytes(ctx, bytes));
    await assert.rejects(verifiedFile(path, sha256));
    await rm(path);
    await stageBytes(ctx, bytes);
    await mkdir(join(ctx.paths.files, 'staging', 'queued'), {
      recursive: true,
    });
    await symlink(victim, queuedFile(ctx, 'drop'));
    await assert.rejects(keepStaged(ctx, { sha256, id: 'drop' }));
    const unchanged = await readFile(victim, 'utf8');
    assert.equal(unchanged, 'private');
  });

  it('refuses a staging parent redirected outside files/', async () => {
    const files = join(dir, 'redirected');
    const outside = join(dir, 'outside');
    await mkdir(files);
    await mkdir(outside);
    await symlink(outside, join(files, 'staging'), 'junction');
    await assert.rejects(
      stageBytes({ paths: { ...ctx.paths, files } }, Buffer.from('private')),
      supportsAnchoredWalk() ? /directory changed/ : { code: 'E_FORBIDDEN' }
    );
    const entries = await readdir(outside);
    assert.deepEqual(entries, []);
  });

  it('sends files under files/ but never the staging folder itself', async () => {
    const files = ctx.paths.files;
    await mkdir(join(files, 'staging', 'puts'), { recursive: true });
    await mkdir(join(files, 'stagingnotes'), { recursive: true });
    await writeFile(join(files, 'staging', 'puts', 'x'), 'staged');
    await writeFile(join(files, 'stagingnotes', 'y'), 'mine');

    await assert.rejects(stageSource(ctx, 'staging/puts/x'), /may send/);
    if (!supportsAnchoredWalk()) {
      await assert.rejects(stageSource(ctx, 'stagingnotes/y'), {
        code: 'E_FORBIDDEN',
      });
      return;
    }
    const staged = await stageSource(ctx, 'stagingnotes/y');
    assert.equal(
      staged.sha256,
      createHash('sha256').update('mine').digest('hex')
    );
  });
});
