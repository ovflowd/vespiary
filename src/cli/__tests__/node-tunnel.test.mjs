import assert from 'node:assert/strict';
import { Readable, Writable } from 'node:stream';
import { after, before, describe, it } from 'node:test';

import { createClusterModule } from '#cluster/index.mjs';
import { createRemoteQueueClient } from '#cluster/remote-queue.mjs';
import { createTunnelClient } from '#cluster/tunnel/client.mjs';
import { getTunnelHub } from '#cluster/tunnel/hub.mjs';
import { createLogger } from '#core/logger.mjs';
import { VERSION } from '#core/version.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { waitUntil } from '#test/wait.mjs';

import { formatMs, printTunnel } from '../commands/node-tunnel.mjs';
import { createOutput } from '../output.mjs';
import { cli } from './fixtures/cli.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { TunnelClient, TunnelHub } from '#cluster/types.d.ts' */

/**
 * An output layer whose text is kept.
 *
 * @returns {{ out: any, text: () => string }} The output and what it wrote
 */
const capture = () => {
  /** @type {string[]} */
  const lines = [];
  const stream = () =>
    new Writable({
      write(chunk, _encoding, callback) {
        lines.push(String(chunk));
        callback();
      },
    });
  const io = {
    stdin: Object.assign(Readable.from([]), { isTTY: false }),
    stdout: stream(),
    stderr: stream(),
    env: {},
    cwd: '/',
    interactive: false,
  };

  return { out: createOutput(io), text: () => lines.join('') };
};

describe('vespiary nodes tunnel', () => {
  /** @type {TestDaemon} */
  let d;
  /** @type {TunnelClient | undefined} */
  let tunnel;

  before(async () => {
    d = await startTestDaemon({
      modules: [createClusterModule()],
    });

    const { token } = await d.services.tokens.create({
      label: 'cli',
      role: 'node',
    });

    await createRemoteQueueClient({ primaryUrl: d.url, token }).join({
      nodeId: 'n_clitunnel',
      name: 'cli',
      labels: [],
      capacity: 1,
      version: VERSION,
    });
    tunnel = createTunnelClient({ primaryUrl: d.url, token });
    tunnel.start({
      nodeId: 'n_clitunnel',
      log: createLogger({ level: 'silent' }),
      handlers: {
        health: async () => ({
          ok: true,
          version: VERSION,
          uptimeMs: 1,
          time: 1,
        }),
        status: async () => ({}),
        logs: async () => ({ text: '' }),
      },
    });

    const hub = /** @type {TunnelHub} */ (getTunnelHub(d.daemon.ctx));

    await waitUntil(() => hub.connected('n_clitunnel'), { what: 'the tunnel' });
    await hub.call('n_clitunnel', 'health');
  });

  after(async () => {
    await tunnel?.stop();
    await d?.stop();
  });

  it('escapes controls in satellite names and versions across human output', () => {
    const { out, text } = capture();
    const name = 'sat\u001b[2J\u0007';
    const version = 'v\u009b31m\u007f';
    printTunnel(out, { transport: 'hub', satellites: [{ name }], events: [] });
    out.table([{ name, version }], [{ key: 'name' }, { key: 'version' }]);
    printTunnel(out, {
      nodeId: 'n_test',
      version,
      ops: [name],
      latency: {},
      heartbeat: { lastPongAt: null },
      inFlight: {},
      traffic: {},
      disconnects: [],
      calls: {},
      requests: {},
    });
    out.success(name);
    assert.ok(text().includes('sat\\x1b[2J\\x07'));
    assert.ok(text().includes('v\\x9b31m\\x7f'));
    assert.doesNotMatch(text().replaceAll('\n', ''), /\p{Cc}/u);
  });

  it("prints a satellite's tunnel from its primary", async () => {
    const env = { VESPIARY_SOCKET: d.socket };
    const human = await cli(['nodes', 'tunnel', 'n_clitunnel'], { env });

    assert.equal(human.code, 0, human.stderr);
    assert.match(human.stdout, /state: +connected/);
    assert.match(human.stdout, /version: +\S+/);
    assert.match(human.stdout, /to node +health +1 +0 +0/);

    const json = await cli(['nodes', 'tunnel', 'n_clitunnel', '--json'], {
      env,
    });

    assert.equal(json.code, 0, json.stderr);
    assert.equal(json.json().nodeId, 'n_clitunnel');

    const own = await cli(['nodes', 'tunnel'], { env });

    assert.equal(own.code, 0, own.stderr);
    assert.match(own.stdout, /listening/);
    assert.match(own.stdout, /Last hour/);
    const sessions = await cli(
      ['nodes', 'tunnel', 'n_clitunnel', '--history'],
      { env }
    );
    assert.equal(sessions.code, 0, sessions.stderr);
    assert.match(sessions.stdout, /n_clitunnel/);
  });

  it("prints a satellite's own end, and the https transport", () => {
    const own = capture();

    printTunnel(own.out, {
      transport: 'tunnel',
      .../** @type {TunnelClient} */ (tunnel).stats(),
    });
    assert.match(own.text(), /primary: +ws:\/\//);
    assert.match(own.text(), /retry: +0 failed in a row/);
    assert.match(own.text(), /from primary +health +1/);

    const https = capture();

    printTunnel(https.out, {
      transport: 'https',
      primary: 'https://primary.example.com/',
    });
    assert.match(https.text(), /transport: +https/);
    assert.equal(formatMs(12.4), '12 ms');
    assert.equal(formatMs(45_000), '45s');
    assert.equal(formatMs(300_000), '5m');
    assert.equal(formatMs(20 * 3_600_000), '20h');
    assert.equal(formatMs(3 * 86_400_000), '3d');
    assert.equal(formatMs(null), '-');
  });
});
