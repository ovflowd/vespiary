import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { mkdir, mkdtempDisposable, readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createManualClock } from '#test/clock.mjs';

import { FILE_LIMITS } from '../constants.mjs';
import { supportsAnchoredWalk } from '../directory.mjs';
import { commitDrop, writeChunk } from '../drops.mjs';
import { shareState } from '../roots.mjs';

/**
 * The sha256 of a buffer.
 *
 * @param {Buffer} data - The bytes
 * @returns {string} The hex digest
 */
const sha = data => createHash('sha256').update(data).digest('hex');

describe('drop commit', () => {
  it('refuses a part that changes between its check and its copy', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-drops-'));
    const inbox = join(dir.path, 'Inbox');
    const stagingDir = join(dir.path, 'staging');
    await mkdir(inbox);
    const state = shareState({
      config: {
        roots: [{ name: 'inbox', path: inbox, mode: 'inbox' }],
        deny: [],
        limits: FILE_LIMITS,
      },
      home: dir.path,
      stagingDir,
      heldDir: join(dir.path, 'held'),
      auditFile: join(dir.path, 'audit.jsonl'),
      protectedPaths: [],
      clock: createManualClock(Date.now()),
      enabled: async () => true,
    });
    const data = Buffer.from('checked bytes');
    const writing = writeChunk(state, {
      root: 'inbox',
      upload: 'upload-0001',
      offset: 0,
      size: data.length,
      data: data.toString('base64'),
    });

    if (!supportsAnchoredWalk()) {
      await assert.rejects(writing, { code: 'E_FORBIDDEN' });
      await assert.rejects(stat(stagingDir), { code: 'ENOENT' });
      return;
    }
    await writing;

    // The inbox target is named only once the part has been hashed, so
    // rewriting the part in place here lands between the check and the copy.
    const part = join(stagingDir, 'upload-0001.part');
    const { paths } = state;
    state.paths = {
      ...paths,
      join: (...segments) => {
        if (segments.at(-1) === 'drop.txt') {
          writeFileSync(part, 'swapped bytes', { flag: 'r+' });
        }

        return paths.join(...segments);
      },
    };

    await assert.rejects(
      commitDrop(state, {
        root: 'inbox',
        upload: 'upload-0001',
        name: 'drop.txt',
        size: data.length,
        sha256: sha(data),
      }),
      /changed while it was committed/
    );
    const landed = await readdir(inbox);
    assert.deepEqual(landed, []);
    await stat(part);
  });
});
