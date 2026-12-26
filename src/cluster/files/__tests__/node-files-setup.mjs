import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { getTunnelHub } from '#cluster/tunnel/hub.mjs';
import { waitUntil } from '#test/wait.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

/**
 * Waits for the primary to see the satellite tunnel.
 * @param {TestDaemon} primary - Tunnel hub host
 * @param {string} nodeId - Satellite node ID
 * @returns {Promise<void>}
 */
export const waitForNodeTunnel = (primary, nodeId) => {
  const hub = getTunnelHub(primary.daemon.ctx);
  return waitUntil(() => Boolean(hub?.connected(nodeId)), {
    what: 'the tunnel',
  });
};

/**
 * Enables files on the primary and waits for the satellite to mirror it.
 * @param {TestDaemon} primary - Daemon managing capabilities
 * @param {TestDaemon} satellite - Daemon mirroring capabilities
 * @param {string} nodeId - Satellite node ID
 */
export const enableNodeFiles = async (primary, satellite, nodeId) => {
  await primary.services.nodes.setCapabilities(
    nodeId,
    { enable: ['files'], disable: [] },
    { by: 'test' }
  );
  await waitUntil(
    async () => {
      const self = await satellite.services.nodes.get(nodeId);

      return self.capabilities.includes('files');
    },
    { what: 'the satellite to mirror files' }
  );
};

/**
 * Writes a test file to a daemon's outgoing directory.
 * @param {TestDaemon} daemon - Owner of the files directory
 * @param {string} name - File name
 * @param {string} text - Contents
 */
export const writeOutgoing = async (daemon, name, text) => {
  const outgoing = join(daemon.daemon.ctx.paths.files, 'outgoing');

  await mkdir(outgoing, { recursive: true });
  await writeFile(join(outgoing, name), text);
};
