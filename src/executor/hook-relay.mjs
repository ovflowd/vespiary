/**
 * Runs inside the sandbox of a push hook, which has no network: offers the
 * proxy of `hook-egress.mjs` on the loopback and runs the command with it.
 * The sandbox has this file alone, so it imports nothing but Node.js.
 *
 * Arguments: the socket of the proxy, then the command and its arguments.
 */
import { spawn } from 'node:child_process';
import { connect, createServer } from 'node:net';
import { constants } from 'node:os';

/** @import { AddressInfo, Socket } from 'node:net' */

const [socket, command, ...args] = process.argv.slice(2);
const local = 'localhost,127.0.0.1,::1';

/** @type {Set<Socket>} */
const open = new Set();

const server = createServer(inside => {
  const outside = connect(socket);
  open.add(inside).add(outside);
  inside.on('close', () => open.delete(inside));
  outside.on('close', () => open.delete(outside));
  inside.on('error', () => outside.destroy());
  outside.on('error', () => inside.destroy());
  inside.pipe(outside).pipe(inside);
});

server.listen(0, '127.0.0.1', () => {
  const { port } = /** @type {AddressInfo} */ (server.address());
  const proxy = `http://127.0.0.1:${port}`;
  const child = spawn(command, args, {
    stdio: 'inherit',
    env: {
      ...process.env,
      HTTP_PROXY: proxy,
      HTTPS_PROXY: proxy,
      http_proxy: proxy,
      https_proxy: proxy,
      NO_PROXY: local,
      no_proxy: local,
      NODE_USE_ENV_PROXY: '1',
    },
  });
  /** @param {number} status - What the relay ends with, once nothing is open */
  const end = status => {
    process.exitCode = status;
    server.close();
    // Both ends: what the command left running may still hold a tunnel.
    open.forEach(connection => connection.destroy());
  };
  child.on('error', error => {
    process.stderr.write(`[vespiary] ${error.message}\n`);
    end(127);
  });
  child.on('exit', (code, signal) => {
    end(signal ? 128 + constants.signals[signal] : (code ?? 1));
  });
});
