import assert from 'node:assert/strict';
import { open, readlink, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { adminEndpoint } from '#core/windows-pipe.mjs';
import { tempDirectory } from '#test/temp.mjs';

// macOS has 104 bytes for sun_path, including the terminating NUL.
const maxSocketBytes = 103;

/**
 * Keep the socket in the fixture's private directory. When the path exceeds
 * the Unix socket limit, use a verified shorter spelling of that directory.
 *
 * @param {string} home - Existing daemon home
 * @param {string} [alias] - Alternate path to that home
 */
export async function testDaemonSocket(home, alias = home) {
  const socket = join(home, 'run', 'vespiary.sock');
  await using resources = new AsyncDisposableStack();
  let path = adminEndpoint(socket);
  if (
    process.platform !== 'win32' &&
    Buffer.byteLength(path) > maxSocketBytes
  ) {
    let parent = alias;
    if (Buffer.byteLength(join(parent, 's')) > maxSocketBytes) {
      assert.equal(
        process.platform,
        'linux',
        'test socket needs a short home alias'
      );
      const directory = await open(home);
      resources.use(directory);
      // The procfs PID can differ from process.pid inside a PID namespace.
      // Use the owning process's descriptor so CLI subprocesses can connect.
      const pid = await readlink('/proc/self');
      parent = join('/proc', pid, 'fd', String(directory.fd));
    }
    const canonical = await realpath(home);
    const target = await realpath(parent);
    assert.equal(target, canonical);
    path = join(parent, 's');
    assert.ok(Buffer.byteLength(path) <= maxSocketBytes, path);
  }
  const lifetime = resources.move();
  return { path, [Symbol.asyncDispose]: () => lifetime.disposeAsync() };
}

/**
 * Create a canonical daemon home and keep its socket path valid across boots.
 *
 * @param {string} [prefix] - Fixture directory prefix
 */
export async function tempDaemonHome(prefix = 'v-') {
  await using resources = new AsyncDisposableStack();
  const home = await tempDirectory(prefix);
  resources.use(home);
  const alias = join(tmpdir(), basename(home.path));
  const socket = await testDaemonSocket(home.path, alias);
  resources.use(socket);
  const lifetime = resources.move();
  return {
    path: home.path,
    socket: socket.path,
    [Symbol.asyncDispose]: () => lifetime.disposeAsync(),
  };
}
