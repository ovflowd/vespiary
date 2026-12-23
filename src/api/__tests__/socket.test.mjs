import assert from 'node:assert/strict';
import { once } from 'node:events';
import { statSync } from 'node:fs';
import { mkdtempDisposable, readdir, rename } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { socketFetch } from '#core/socket-fetch.mjs';
import { socketPath } from '#test/socket.mjs';

import { createSocketServer } from '../socket.mjs';

/**
 * A socket server that answers whether it takes the caller for the admin.
 *
 * @param {string} path - The socket path
 * @returns {ReturnType<typeof createSocketServer>} The server
 */
const adminServer = path => {
  const server = createSocketServer({
    path,
    handler: () => (req, res) => {
      res.end(String(server.isSocket(req.socket)));
    },
  });

  return server;
};

describe(
  'the admin socket',
  { skip: process.platform === 'win32' && 'a named pipe on Windows' },
  () => {
    let umask = 0;

    before(() => {
      // As in the systemd unit, where the agent user shares the group.
      umask = process.umask(0o007);
    });

    after(() => {
      process.umask(umask);
    });

    it('is never open to anybody but its owner, from the moment it exists', async () => {
      await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-sock-'));
      /** @type {Set<string>} */
      const modes = new Set();

      for (let i = 0; i < 50; i += 1) {
        const path = socketPath(dir.path, `${i}.sock`);
        const server = adminServer(path);
        let listening = false;
        /** Reads the socket's mode on every turn of the event loop. */
        const watch = () => {
          const found = statSync(path, { throwIfNoEntry: false });

          if (found) {
            modes.add((found.mode & 0o777).toString(8));
          }

          if (!listening) {
            setImmediate(watch);
          }
        };

        setImmediate(watch);
        await server.listen();
        listening = true;
        await server.close();
      }

      assert.deepEqual([...modes], ['600']);
    });

    it('takes the path from a daemon that is gone, not from one that answers, and leaves nothing else there', async () => {
      await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-sock-'));
      const path = socketPath(dir.path, 'admin.sock');
      const gone = createServer().listen(socketPath(dir.path, 'gone.sock'));
      await once(gone, 'listening');
      await rename(socketPath(dir.path, 'gone.sock'), path);
      gone.close();
      await once(gone, 'close');

      const server = adminServer(path);
      await server.listen();
      const left = await readdir(dir.path);
      assert.deepEqual(left, ['admin.sock']);
      const response = await socketFetch(path, '/');
      const admin = await response.text();
      assert.equal(admin, 'true');

      await assert.rejects(
        adminServer(path).listen(),
        /another daemon is listening/
      );
      await server.close();
      const closed = await readdir(dir.path);
      assert.deepEqual(closed, []);
    });
  }
);
