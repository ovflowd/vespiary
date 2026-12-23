// A satellite in a process of its own: Node.js reads the proxy variables when
// it starts. Says how its tunnel is once it is up or has failed, and stops when
// stdin ends.
import { once } from 'node:events';

import { createClusterModule } from '#cluster/index.mjs';
import { getQueue } from '#cluster/queue.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { waitUntil } from '#test/wait.mjs';

const [primaryUrl, token] = process.argv.slice(2);
const satellite = await startTestDaemon({
  env: {
    VESPIARY_CLUSTER_MODE: 'satellite',
    VESPIARY_PRIMARY_URL: primaryUrl,
    VESPIARY_NODE_TOKEN: token,
    VESPIARY_NODE_NAME: 'behind-a-proxy',
  },
  modules: [
    createClusterModule({ satellite: { intervalMs: 50, retryMinMs: 50 } }),
  ],
});
const { tunnel } = /** @type {any} */ (getQueue(satellite.daemon.ctx));

await waitUntil(() => tunnel.connected() || tunnel.stats().lastError, {
  what: 'the tunnel or its failure',
});
const { state, lastError } = tunnel.stats();

process.stdout.write(
  `${JSON.stringify({ state, error: lastError?.message ?? null })}\n`
);
process.stdin.resume();
await once(process.stdin, 'end');
await satellite.stop();
