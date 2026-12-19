import { once } from 'node:events';
import { chmod, lstat, unlink } from 'node:fs/promises';
import { createServer } from 'node:http';

import { VespiaryError } from '#core/errors.mjs';
import { isNotFound } from '#core/fs.mjs';
import { socketAnswers } from '#core/net.mjs';
import { restrictPipe } from '#core/windows-pipe.mjs';

/** @import { RequestListener } from 'node:http' */
/** @import { Socket } from 'node:net' */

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
 * The unix socket listener: an HTTP server sharing the TCP server's request
 * handler, which remembers its connections so requests can be told apart.
 *
 * @param {{ path: string, handler: () => RequestListener }} options - The
 * socket path, and the handler (available once Fastify is ready)
 * @returns
 * {{ isSocket: (socket: Socket) => boolean, listen: () => Promise<void>, close: () => Promise<void> }}
 * The socket server
 */
export const createSocketServer = ({ path, handler }) => {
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

  return {
    /**
     * Whether a connection came in over the unix socket.
     *
     * @param {Socket} socket - The request's socket
     * @returns {boolean} True for a unix socket connection
     */
    isSocket: socket => connections.has(socket),

    /**
     * Clears a stale socket file, listens, and makes the socket owner-only.
     *
     * @returns {Promise<void>}
     */
    async listen() {
      if (!pipe) {
        await prepareSocketPath(path);
      }
      server.listen(path);
      await once(server, 'listening');
      try {
        if (pipe) {
          await restrictPipe(path);
        } else {
          await chmod(path, 0o600);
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
