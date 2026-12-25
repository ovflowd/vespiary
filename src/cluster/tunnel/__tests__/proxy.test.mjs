import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer as createProxy } from 'node:http';
import { connect } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { after, before, it } from 'node:test';
import { createServer as createTlsServer } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { startTestDaemon } from '#test/daemon.mjs';
import { tempDirectory } from '#test/temp.mjs';

import { createClusterModule } from '../index.mjs';

/** @import { AddressInfo, Server, Socket } from 'node:net' */
/** @import { TestDaemon } from '#test/types.d.ts' */

const SATELLITE = fileURLToPath(
  new URL('../../__tests__/fixtures/proxied-satellite.mjs', import.meta.url)
);

const TUNNEL = fileURLToPath(
  new URL('./fixtures/proxied-tunnel.mjs', import.meta.url)
);

/** A name that only the proxy knows. */
const PRIMARY = 'primary.example.invalid';

const LOGIN = `Basic ${Buffer.from('node:pass word').toString('base64')}`;

/**
 * Listens on a free port of this machine.
 *
 * @param {Server} server - The server
 * @returns {Promise<number>} The port
 */
const listen = async server => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return /** @type {AddressInfo} */ (server.address()).port;
};

/**
 * Passes on what two connections say until one ends.
 *
 * @param {Socket} a
 * @param {Socket} b
 */
const pair = (a, b) => {
  for (const [from, to] of [
    [a, b],
    [b, a],
  ]) {
    from.on('error', () => to.destroy());
    from.on('close', () => to.destroy());
    from.pipe(to);
  }
};

const resources = new AsyncDisposableStack();
/** @type {TestDaemon} */
let primary;
/** @type {string} */
let ca;
/** The primary's port behind TLS. */
let port = 0;
let proxyPort = 0;
/** How many connections the proxy still accepts without passing them on. */
let silent = 0;
/** How many of those the node has not closed yet. */
let waiting = 0;
/**
 * What the proxy was asked for.
 *
 * @type {{ target: string, login: string | undefined, waiting: number }[]}
 */
const asked = [];

before(async () => {
  const dir = await tempDirectory('v-proxy-');
  resources.use(dir);
  ca = join(dir.path, 'ca.pem');
  const key = join(dir.path, 'key.pem');
  await promisify(execFile)('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '1',
    '-subj',
    `/CN=${PRIMARY}`,
    '-addext',
    `subjectAltName=DNS:${PRIMARY},IP:127.0.0.1`,
    '-keyout',
    key,
    '-out',
    ca,
  ]);
  primary = await startTestDaemon({ modules: [createClusterModule()] });
  resources.defer(() => primary.stop());

  /** @type {Set<Socket>} */
  const open = new Set();
  const cert = await readFile(ca);
  const secret = await readFile(key);
  const front = createTlsServer({ cert, key: secret }, socket =>
    pair(socket, connect(Number(new URL(primary.url).port), '127.0.0.1'))
  );
  const proxy = createProxy((_request, response) => {
    response.writeHead(405).end();
  });
  proxy.on('connect', (request, socket) => {
    const login = request.headers['proxy-authorization'];
    asked.push({ target: request.url ?? '', login, waiting });
    if (login !== LOGIN) {
      socket.end(
        'HTTP/1.1 407 Proxy Authentication Required\r\ncontent-length: 0\r\n\r\n'
      );
      return;
    }
    if (silent > 0) {
      silent -= 1;
      socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
      socket.resume();
      waiting += 1;
      socket.on('end', () => {
        waiting -= 1;
        socket.end();
      });
      return;
    }
    const upstream = connect(port, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
      pair(/** @type {Socket} */ (socket), upstream);
    });
  });
  for (const server of [front, proxy]) {
    server.on('connection', socket => {
      open.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => open.delete(socket));
    });
    resources.defer(() => {
      server.close();
      open.forEach(socket => socket.destroy());
    });
  }
  port = await listen(front);
  proxyPort = await listen(proxy);
});

after(() => resources.disposeAsync());

/**
 * Starts a node in a process of its own and waits for what it says.
 *
 * @param {string} url - The primary as the node knows it
 * @param {Record<string, string>} env - Its proxy variables
 * @param {string} [script] - What to run
 * @returns {Promise<any>} The tunnel
 */
const tunnelOf = async (url, env, script = SATELLITE) => {
  const { token } = await primary.services.tokens.create({
    label: `satellite-${asked.length}-${url}`,
    role: 'node',
  });
  const rest = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/_proxy$/i.test(name))
  );
  const child = spawn(
    process.execPath,
    ['--experimental-test-module-mocks', script, url, token],
    {
      env: { ...rest, NODE_EXTRA_CA_CERTS: ca, ...env },
      stdio: ['pipe', 'pipe', 'inherit'],
      // A connection that stays open would keep it running.
      timeout: 60_000,
    }
  );
  const ended = once(child, 'exit');
  try {
    const lines = createInterface({ input: child.stdout });
    for await (const line of lines) {
      return JSON.parse(line);
    }
    throw new Error('the satellite said nothing');
  } finally {
    child.stdin.end();
    await ended;
  }
};

it('opens the tunnel through the proxy that the node needs', async () => {
  asked.length = 0;
  const tunnel = await tunnelOf(`https://${PRIMARY}`, {
    NODE_USE_ENV_PROXY: '1',
    HTTPS_PROXY: `http://node:pass%20word@127.0.0.1:${proxyPort}`,
    NO_PROXY: 'localhost,127.0.0.1',
  });
  assert.deepEqual(tunnel, { state: 'connected', error: null });
  assert.ok(asked.length > 0);
  for (const request of asked) {
    assert.deepEqual(request, {
      target: `${PRIMARY}:443`,
      login: LOGIN,
      waiting: 0,
    });
  }
});

it('opens the tunnel past the proxy where NO_PROXY names the primary', async () => {
  asked.length = 0;
  const tunnel = await tunnelOf(`https://127.0.0.1:${port}`, {
    NODE_USE_ENV_PROXY: '1',
    HTTPS_PROXY: `http://node:pass%20word@127.0.0.1:${proxyPort}`,
    NO_PROXY: 'localhost,127.0.0.1',
  });
  assert.deepEqual(tunnel, { state: 'connected', error: null });
  assert.deepEqual(asked, []);
});

it('tries again when nothing comes after the proxy has answered', async () => {
  asked.length = 0;
  silent = 1;
  const errors = await tunnelOf(
    `https://${PRIMARY}`,
    {
      NODE_USE_ENV_PROXY: '1',
      HTTPS_PROXY: `http://node:pass%20word@127.0.0.1:${proxyPort}`,
    },
    TUNNEL
  );
  // The primary answers the second try: it does not know this node.
  assert.deepEqual(errors, [
    { status: null, message: 'the connection took too long to open' },
    { status: 403, message: 'Unexpected server response: 403' },
  ]);
  assert.deepEqual(
    asked.slice(0, 2).map(request => request.waiting),
    [0, 0]
  );
});
