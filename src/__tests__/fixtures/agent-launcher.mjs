import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';

import { socketPath } from './socket.mjs';

/** @import { ExecutorHarness } from '#test/types.d.ts' */

const LAUNCHER_ENTRY = fileURLToPath(
  import.meta.resolve('#executor/__tests__/fixtures/agent-launcher-entry.mjs')
);

/**
 * Runs a node's jobs as an agent user, which is the test's own:
 * socket activation as `vespiary-agent.socket` does it.
 *
 * @param {AsyncDisposableStack} resources - Test cleanup
 * @param {ExecutorHarness} h - The node
 * @returns {Promise<ReturnType<ExecutorHarness['executor']>>} The executor, not
 * started yet
 */
export const isolatedExecutor = async (resources, h) => {
  const socket = socketPath(h.paths.home, 'launch.sock');
  const server = createServer(connection => {
    const child = spawn(process.execPath, [LAUNCHER_ENTRY, h.paths.home], {
      stdio: [connection, 'ignore', 'inherit'],
      detached: true,
    });
    child.once('spawn', () => connection.destroy());
    child.unref();
  });
  server.listen(socket);
  await once(server, 'listening');
  resources.defer(() => {
    server.close();
  });
  const umask = process.umask(0o007);
  resources.defer(() => {
    process.umask(umask);
  });
  const uid = process.getuid?.() ?? 0;
  const executor = h.executor({ isolation: { socket, uid } });
  resources.defer(() => executor.stop());
  return executor;
};
