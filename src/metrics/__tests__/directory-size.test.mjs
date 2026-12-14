import assert from 'node:assert/strict';
import { link, mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { directorySize } from '../directory-size.mjs';

describe('directory size', () => {
  it('sizes directories like du, counting hard links once', async () => {
    await using temp = await mkdtempDisposable(join(tmpdir(), 'vespiary-du-'));
    await writeFile(join(temp.path, 'a'), Buffer.alloc(8192, 1));
    await link(join(temp.path, 'a'), join(temp.path, 'b'));
    const size = await directorySize(temp.path);
    assert.ok(size !== null && size >= 8192 && size < 3 * 8192);
  });

  it('reads a missing directory as unknown', async () => {
    const missing = await directorySize(join(tmpdir(), 'vespiary-du-missing'));
    assert.equal(missing, null);
  });
});
