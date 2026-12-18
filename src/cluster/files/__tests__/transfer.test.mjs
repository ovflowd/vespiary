import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { FILE_CHUNK_BYTES, MAX_FILE_BYTES } from '../constants.mjs';
import { fetchFile, stageSource } from '../transfer.mjs';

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
      /grew/
    );
    assert.equal(node.reads(), 2);
    const kept = await readdir(join(ctx.paths.files, 'nodes', 'n2'));
    assert.deepEqual(kept, []);
  });

  it('sends files under files/ but never the staging folder itself', async () => {
    const files = ctx.paths.files;
    await mkdir(join(files, 'staging', 'puts'), { recursive: true });
    await mkdir(join(files, 'stagingnotes'), { recursive: true });
    await writeFile(join(files, 'staging', 'puts', 'x'), 'staged');
    await writeFile(join(files, 'stagingnotes', 'y'), 'mine');

    await assert.rejects(stageSource(ctx, 'staging/puts/x'), /may send/);
    const staged = await stageSource(ctx, 'stagingnotes/y');
    assert.equal(
      staged.sha256,
      createHash('sha256').update('mine').digest('hex')
    );
  });
});
