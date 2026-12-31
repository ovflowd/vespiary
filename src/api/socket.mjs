import { once } from 'node:events';
import {
  chmod,
  lstat,
  mkdtempDisposable,
  rename,
  unlink,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';

import { VespiaryError } from '#core/errors.mjs';
import { isNotFound } from '#core/file-entry.mjs';
import { socketAnswers } from '#core/net.mjs';
import { restrictPipe } from '#core/windows-pipe.mjs';

/** @import { RequestListener, Server } from 'node:http' */
/** @import { Socket } from 'node:net' */
/** @import { UpgradeHandler } from './types.d.ts' */

/**
 * Removes a stale socket file left by a crashed daemon; refuses when a live
 * daemon still answers on it.
 *
 * @param {string} path - The socket path
 * @returns {Promise<void>}
 */
const prepareSocketPath = async path => {
  try {
    const stats = await lstat(path);

    if (!stats.isSocket()) {
      throw new VespiaryError(
        'E_CONFLICT',
        `${path} exists and is not a socket`
      );
    }
  } catch (error) {
    if (isNotFound(error)) {
      return;
    }

    throw error;
  }

  const alive = await socketAnswers(path);

  if (alive) {
    throw new VespiaryError(
      'E_CONFLICT',
      `another daemon is listening on ${path}`
    );
  }

  await unlink(path);
};

/**
 * Removes a socket file, ignoring one that is already gone.
 *
 * @param {string} path - The socket path
 * @returns {Promise<void>}
 */
const removeSocketFile = async path => {
  try {
    await unlink(path);
  } catch {
    // Already gone, or never created.
  }
};

/**
 * Gives every caller the name of the machine they are on as their address, so
 * that nobody counts as local, and each machine has a rate limit of its own.
 *
 * @param {Server} server - The machine's entrance
 * @param {{ name: string, onUpgrade: UpgradeHandler }} machine - Its name, and
 * who takes its upgrades
 * @returns {void}
 */
const nameCallers = (server, { name, onUpgrade }) => {
  server.prependListener('connection', socket => {
    Object.defineProperty(socket, 'remoteAddress', { value: name });
  });

  for (const event of ['request', 'upgrade']) {
    server.prependListener(event, req => {
      // No proxy is in between, so this would be a caller with another name.
      delete req.headers['x-forwarded-for'];
    });
  }

  server.on('upgrade', onUpgrade);
};

/**
 * Listens on a unix socket that is owner-only from the start: whoever connects
 * stays connected when the mode changes later. So the socket is made in a
 * folder only the owner can enter, and moved to its path once its mode is set.
 *
 * @param {Server} server - The server
 * @param {string} path - The socket path
 * @returns {Promise<void>}
 */
const listenPrivately = async (server, path) => {
  await using dir = await mkdtempDisposable(`${dirname(path)}/.`);
  // Short names: a socket's path may have only about 100 characters.
  const socket = join(dir.path, 's');

  server.listen(socket);
  await once(server, 'listening');
  await chmod(socket, 0o600);
  await rename(socket, path);
};

/**
 * A unix socket listener: an HTTP server sharing the TCP server's request
 * handler, which remembers its connections so requests can be told apart.
 *
 * With `machine` it is the entrance of another machine, for the SSH connection
 * to it.
 *
 * @param {{ path: string, handler: () => RequestListener, machine?: { name: string, onUpgrade: UpgradeHandler } }}
 * options - The socket path, the handler (available once Fastify is ready), and
 * the machine with who takes its upgrades
 * @returns
 * {{ isSocket: (socket: Socket) => boolean, listen: () => Promise<void>, close: () => Promise<void> }}
 * The socket server
 */
export const createSocketServer = ({ path, handler, machine }) => {
  /** @type {WeakSet<Socket>} */
  const connections = new WeakSet();
  const server = createServer((req, res) => {
    if (!connections.has(req.socket)) {
      req.socket.destroy();
      return;
    }
    handler()(req, res);
  });
  let listening = false;

  const pipe = process.platform === 'win32';
  server.on('connection', socket => {
    if (pipe && !listening) {
      return;
    }
    connections.add(socket);
  });
  if (machine) {
    nameCallers(server, machine);
  }

  return {
    /**
     * Whether a connection came in over the unix socket.
     *
     * @param {Socket} socket - The request's socket
     * @returns {boolean} True for a unix socket connection
     */
    isSocket: socket => connections.has(socket),

    /**
     * Clears a stale socket file and listens, for the owner only.
     *
     * @returns {Promise<void>}
     */
    async listen() {
      if (!pipe) {
        await prepareSocketPath(path);
      }
      try {
        if (pipe) {
          server.listen(path);
          await once(server, 'listening');
          await restrictPipe(path);
        } else {
          await listenPrivately(server, path);
        }
      } catch (error) {
        server.closeAllConnections();
        server.close();
        throw error;
      }
      listening = true;
    },

    /**
     * Drops every connection, stops listening and removes the socket file.
     *
     * @returns {Promise<void>}
     */
    async close() {
      if (!listening) {
        return;
      }

      server.closeAllConnections();

      const closed = once(server, 'close');

      server.close();
      await closed;
      if (!pipe) {
        await removeSocketFile(path);
      }
    },
  };
};
