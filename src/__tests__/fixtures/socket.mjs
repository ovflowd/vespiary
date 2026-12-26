import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { after } from 'node:test';

import { shortDirectory } from './temp.mjs';

// The private directory belongs to this test process, even outside the gate.
const resources = new AsyncDisposableStack();
after(() => resources.disposeAsync());
export const socketRoot = await shortDirectory(tmpdir(), resources);
assert.equal(realpathSync(socketRoot), realpathSync(tmpdir()));

/**
 * Use the same private fixture directory with a shorter Unix socket path.
 * @param {string} dir - Fixture below TMPDIR
 * @param {string[]} parts - Path within the directory
 * @returns {string}
 */
export const socketPath = (dir, ...parts) =>
  join(socketRoot, relative(tmpdir(), dir), ...parts);
