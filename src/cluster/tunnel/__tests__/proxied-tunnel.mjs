// Only the tunnel of a satellite, in a process of its own: Node.js reads the
// proxy variables when it starts. Says why the first two connections failed, and
// stops when stdin ends.
import { once } from 'node:events';

import { createLogger } from '#core/logger.mjs';
import { waitUntil } from '#test/wait.mjs';

import { createTunnelClient } from '../../tunnel-client.mjs';

const [primaryUrl, token] = process.argv.slice(2);
const tunnel = createTunnelClient({ primaryUrl, token });
tunnel.start({
  nodeId: 'behind-a-proxy',
  handlers: /** @type {any} */ ({}),
  log: createLogger({ level: 'silent' }),
  openMs: 1000,
  retryMinMs: 50,
  retryMaxMs: 50,
});

const errors = [];
for (const failures of [1, 2]) {
  await waitUntil(() => tunnel.stats().retry.failures >= failures, {
    what: `failure ${failures}`,
  });
  const { status, message } = tunnel.stats().lastError ?? {};
  errors.push({ status, message });
}

process.stdout.write(`${JSON.stringify(errors)}\n`);
process.stdin.resume();
await once(process.stdin, 'end');
await tunnel.stop();
