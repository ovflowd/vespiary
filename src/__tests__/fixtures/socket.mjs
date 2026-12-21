import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

// The gate holds the directory open until all test workers have exited.
export const socketRoot = process.env.VESPIARY_SOCKET_TMPDIR ?? tmpdir();
assert.equal(realpathSync(socketRoot), realpathSync(tmpdir()));

/**
 * Use the same private fixture directory with a shorter Unix socket path.
 * @param {string} dir - Fixture below TMPDIR
 * @param {string[]} parts - Path within the directory
 */
export const socketPath = (dir, ...parts) =>
  join(socketRoot, relative(tmpdir(), dir), ...parts);
