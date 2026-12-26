import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { describe, it, mock } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { freePort } from '#test/ssh-machine.mjs';
import { waitUntil } from '#test/wait.mjs';

import * as constants from '../constants.mjs';

const PORT = await freePort();
/** Short enough to wait for. */
const SOON = 20;
mock.module('../constants.mjs', {
  namedExports: {
    ...constants,
    FORWARD_PORT: PORT,
    FORWARD_RETRY_MAX_MS: SOON,
  },
});

const { longestWait, strangerOn } = await import('../forward-port.mjs');
const { createPrimaryClient } = await import('../primary.mjs');
const { createTunnelClient } = await import('../tunnel/client.mjs');
const { createSatelliteAgent } = await import('../satellite.mjs');

const HEX = PORT.toString(16).toUpperCase().padStart(4, '0');
const ME = 1000;
const THEM = 1001;

/**
 * A line of /proc/net/tcp.
 *
 * @param {string} local - The local address
 * @param {number} uid - Whose socket it is
 * @param {string} [state] - Its state, listening by default
 * @returns {string} The formatted line.
 */
const row = (local, uid, state = '0A') =>
  `   0: ${local} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000  ${uid}        0 1740202 2 0000000000000000 100 0 0 10 0`;

const EVERYWHERE = '0'.repeat(32);

describe("the primary's port on a node", () => {
  /** @type {[string, string, number | undefined][]} */
  const cases = [
    ['is free', '', undefined],
    ['belongs to the sshd of this user', row(`0100007F:${HEX}`, ME), undefined],
    ['belongs to root', row(`0100007F:${HEX}`, 0), undefined],
    ['belongs to another user', row(`0100007F:${HEX}`, THEM), THEM],
    ['is taken on every address', row(`00000000:${HEX}`, THEM), THEM],
    [
      'is taken on every address of IPv6',
      row(`${EVERYWHERE}:${HEX}`, THEM),
      THEM,
    ],
    ['is taken on another address', row(`0200007F:${HEX}`, THEM), undefined],
    ['is only called', row(`0100007F:${HEX}`, THEM, '01'), undefined],
    ['is another one', row('0100007F:0016', THEM), undefined],
  ];

  for (const [what, table, stranger] of cases) {
    it(`${what}: ${stranger ? 'refused' : 'fine'}`, () => {
      const header = '  sl  local_address rem_address   st tx_queue\n';
      assert.equal(strangerOn(`${header}${table}\n`, ME), stranger);
    });
  }

  it('gets nothing from a node while another user has it', async t => {
    /** @type {string[]} */
    const asked = [];
    const server = createServer((request, response) => {
      asked.push(String(request.url));
      response.end('{}');
    }).listen(PORT, '127.0.0.1');
    t.after(() => server.close());
    await once(server, 'listening');
    const primaryUrl = `http://127.0.0.1:${PORT}`;
    const token = 'vsp_t_1_secret';
    const client = createPrimaryClient({ primaryUrl, token });
    // The server is this user's: the node is another one.
    const uid = Number(process.getuid?.());
    const getuid = mock.method(
      /** @type {any} */ (process),
      'getuid',
      () => uid + 1
    );

    await assert.rejects(client.request('GET', '/cluster/info'), {
      code: 'E_UNAVAILABLE',
      message: new RegExp(`port ${PORT} .*another user \\(uid ${uid}\\)`),
    });
    const tunnel = createTunnelClient({ primaryUrl, token });
    tunnel.start({
      nodeId: 'n_1',
      handlers: /** @type {any} */ ({}),
      log: createLogger({ level: 'silent' }),
      retryMinMs: 10,
    });
    t.after(() => tunnel.stop());
    await waitUntil(() => tunnel.stats().lastError !== null);
    assert.match(String(tunnel.stats().lastError?.message), /another user/);
    assert.deepEqual(asked, []);

    getuid.mock.restore();
    await client.request('GET', '/cluster/info');
    assert.equal(asked.at(-1) ?? 'nothing', '/api/v1/cluster/info');
  });

  it('is tried again soon, unlike an address elsewhere', async t => {
    const primaryUrl = `http://127.0.0.1:${PORT}`;
    const log = createLogger({ level: 'silent' });
    assert.equal(longestWait(primaryUrl, 60_000), SOON);
    assert.equal(longestWait(primaryUrl, SOON / 2), SOON / 2);
    assert.equal(longestWait('https://vespiary.example.com', 60_000), 60_000);

    const tunnel = createTunnelClient({ primaryUrl, token: 'vsp_t_1_secret' });
    const handlers = /** @type {any} */ ({});
    tunnel.start({ nodeId: 'n_1', handlers, log });
    t.after(() => tunnel.stop());
    await waitUntil(() => tunnel.stats().retry.failures > 5);
    assert.equal(tunnel.stats().retry.maxMs, SOON);

    let joins = 0;
    const client = /** @type {any} */ ({
      baseUrl: primaryUrl,
      join: async () => {
        joins += 1;
        throw new Error('nothing listens there');
      },
    });
    const node = { services: {}, config: { cluster: {} }, log };
    const agent = createSatelliteAgent(/** @type {any} */ (node), { client });
    agent.start();
    t.after(() => agent.stop());
    await waitUntil(() => joins > 5);
  });
});
