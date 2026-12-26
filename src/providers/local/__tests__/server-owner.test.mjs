import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { connect, createServer, Socket } from 'node:net';
import os, { endianness, networkInterfaces, userInfo } from 'node:os';
import { describe, it } from 'node:test';

import { providersSchema } from '#config/sections/agents.mjs';
import { defaultSettings } from '#config/settings.mjs';
import { skipUnless } from '#test/host.mjs';
import {
  createModelServer,
  requiresServerOwner,
  runAsOtherUser,
  useOwnName,
} from '#test/model-server.mjs';

import { buildOptions } from '../../__tests__/fixtures/build-options.mjs';
import { createOllamaAdapter } from '../index.mjs';
import {
  localFetch,
  recognisedOwner,
  serverOf,
  serverProblem,
} from '../local-fetch.mjs';
import { createModelManager } from '../manager.mjs';
import { LOCAL_RUNTIMES } from '../runtimes.mjs';
import {
  parseLsof,
  parseSockets,
  portHolder,
  serverOwner,
} from '../server-owner.mjs';

/** @import { AddressInfo } from 'node:net' */
/** @import { LocalServer } from '../types.d.ts' */

/**
 * The Ollama a URL names.
 *
 * @param {string} url - Its origin
 * @param {string} [serverUser] - Who else may run it
 * @returns {LocalServer} The server
 */
const ollamaAt = (url, serverUser) => ({ id: 'ollama', url, serverUser });

/**
 * Whether the settings take a server user.
 *
 * @param {unknown} serverUser - The value
 * @returns {boolean} True when they do
 */
const takesUser = serverUser =>
  providersSchema.safeParse({ ollama: { serverUser } }).success;

/** Listens, so the kernel completes connections, then never takes one. */
const NEVER_ACCEPTS = `
const server = require('node:net').createServer().listen(0, '127.0.0.1', () => {
  require('node:fs').writeSync(1, String(server.address().port));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
});`;

/** Resets every connection as soon as it has it. */
const HANGS_UP = `
const server = require('node:net').createServer(socket => socket.resetAndDestroy());
server.listen(0, '127.0.0.1', () => {
  require('node:fs').writeSync(1, String(server.address().port));
});`;

/** `/proc/net/tcp6` with a listener, an accepted, a waiting and a closed connection. */
const TABLE = `  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000000000000000000000000000:2CAA 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000   998        0 1001 1 0000 100 0 0 10 0
   1: 0000000000000000FFFF00000100007F:2CAA 0000000000000000FFFF00000100007F:C001 01 00000000:00000000 00:00000000 00000000   998        0 1002 1 0000 20 4 30 10 -1
   2: 00000000000000000000000001000000:2CAA 00000000000000000000000001000000:C002 01 00000000:00000000 00:00000000 00000000     0        0 0 1 0000 20 4 30 10 -1
   3: 0000000000000000FFFF00000100007F:C001 0000000000000000FFFF00000100007F:2CAA 01 00000000:00000000 00:00000000 00000000   500        0 1003 1 0000 20 4 30 10 -1
`;

useOwnName();

describe('who serves a local port', () => {
  it(
    'reads both ends, the owner and whether a connection was accepted',
    { skip: skipUnless(endianness() === 'LE', 'requires a little-endian CPU') },
    () => {
      assert.deepEqual(parseSockets(TABLE, 11434), [
        {
          local: '[::]:11434',
          remote: '[::]:0',
          listens: true,
          uid: 998,
          inode: 1001,
        },
        {
          local: '127.0.0.1:11434',
          remote: '127.0.0.1:49153',
          listens: false,
          uid: 998,
          inode: 1002,
        },
        {
          local: '[::1]:11434',
          remote: '[::1]:49154',
          listens: false,
          uid: 0,
          inode: 0,
        },
      ]);
    }
  );

  it('takes no incomplete row for an accepted connection', () => {
    const [header, , accepted] = TABLE.split('\n');
    const short = accepted.trimStart().split(/\s+/).slice(0, 8).join(' ');
    const [row] = parseSockets([header, short].join('\n'), 11434);

    assert.equal(row.inode, 0);
  });

  it('names the holder of a port that leads elsewhere only when it is one user', () => {
    const row = { remote: '0.0.0.0:0', listens: true, inode: 1 };
    const root = { ...row, local: '0.0.0.0:11434', uid: 0 };
    const other = { ...row, local: '127.0.0.1:11434', uid: 1001 };

    assert.equal(portHolder([root], '127.0.0.1:11434'), 0);
    assert.equal(portHolder([other, root], '127.0.0.1:11434'), null);
    assert.equal(
      portHolder([{ ...root, local: '10.0.0.5:11434' }], '127.0.0.1:11434'),
      null
    );
    assert.equal(
      portHolder([{ ...root, listens: false }], '127.0.0.1:11434'),
      null
    );
    assert.equal(portHolder([], '127.0.0.1:11434'), null);
  });

  it('finds the server side of a connection in what lsof lists', () => {
    const link = { server: '127.0.0.1:11434', client: '127.0.0.1:50001' };
    const output = [
      'p10',
      'u501',
      'f20',
      `n${link.client}->${link.server}`,
      'p11',
      'u502',
      'f4',
      'n127.0.0.1:11434',
      'f5',
      `n${link.server}->${link.client}`,
    ].join('\n');

    assert.equal(parseLsof(output, link), 502);
    assert.equal(
      parseLsof(output, { ...link, client: '127.0.0.1:50002' }),
      null
    );
  });

  it('uses the servers of root, Ollama, the daemon and the user the settings name', () => {
    const own = process.getuid?.() ?? 0;

    assert.ok(recognisedOwner({ uid: 0, name: 'root' }, null));
    assert.ok(recognisedOwner({ uid: 997, name: 'ollama' }, null));
    assert.ok(recognisedOwner({ uid: own, name: null }, null));
    assert.ok(recognisedOwner({ uid: 1234567, name: 'anna' }, 'anna'));
    assert.ok(recognisedOwner({ uid: 1234567, name: null }, '1234567'));
    for (const name of ['vespiary-agent', 'vespiary-ci-1', 'anna', null]) {
      assert.equal(recognisedOwner({ uid: 1234567, name }, null), false);
      assert.equal(recognisedOwner({ uid: 1234567, name }, 'bob'), false);
    }
  });

  it('takes no user of jobs or runners as the server user', () => {
    assert.deepEqual(
      ['anna', '1001', '*', null, 'vespiary-agent', 'vespiary-ci-1', 'a b'].map(
        takesUser
      ),
      [true, true, true, true, false, false, false]
    );
    assert.ok(!('serverUser' in defaultSettings().providers.ollama));
  });

  for (const host of ['127.0.0.1', '::1', '::']) {
    it(
      `tells who accepted a connection to ${host}`,
      { skip: requiresServerOwner() },
      async () => {
        await using server = await createModelServer(host);
        const socket = connect(server.port, host === '::' ? '127.0.0.1' : host);
        await once(socket, 'connect');
        const owner = await serverOwner(socket);
        socket.destroy();

        assert.deepEqual(owner, { here: true, uid: userInfo().uid });
      }
    );
  }

  it(
    'takes a server for another machine only when no socket and no address of this one says otherwise',
    { skip: requiresServerOwner() },
    async () => {
      await using server = await createModelServer();
      const end = { remotePort: server.port, localPort: 1 };
      const elsewhere = await serverOwner({
        ...end,
        remoteAddress: '192.0.2.1',
        localAddress: '192.0.2.7',
      });
      // Led into another network namespace, by the one who holds the port.
      const published = await serverOwner({
        ...end,
        remoteAddress: '127.0.0.1',
        localAddress: '127.0.0.1',
      });
      const unknown = await serverOwner({
        ...end,
        remoteAddress: '::ffff:192.0.2.7',
        localAddress: '192.0.2.7',
      });

      assert.equal(elsewhere.here, false);
      assert.deepEqual(published, { here: true, uid: userInfo().uid });
      assert.deepEqual(unknown, { here: true, uid: null });
    }
  );

  it('knows the second address of a network card, which a connection to it does not come from', async t => {
    const link = {
      remoteAddress: '::ffff:192.0.2.9',
      remotePort: 1,
      localAddress: '192.0.2.7',
      localPort: 2,
    };
    const unknown = await serverOwner(link);
    const eth0 = [{ address: '192.0.2.7' }, { address: '192.0.2.9' }];
    t.mock.method(os, 'networkInterfaces', () => /** @type {any} */ ({ eth0 }));
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    const listed = await serverOwner(link);

    assert.deepEqual(unknown, { here: false, uid: null });
    assert.deepEqual(listed, { here: true, uid: null });
  });

  it('cannot tell on a system without a way to look', async () => {
    const end = { remotePort: 11434, localPort: 1 };
    const here = await serverOwner(
      { ...end, remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' },
      'win32'
    );
    const elsewhere = await serverOwner(
      { ...end, remoteAddress: '192.0.2.1', localAddress: '192.0.2.7' },
      'win32'
    );

    assert.deepEqual(here, { here: true, uid: null });
    assert.deepEqual(elsewhere, { here: false, uid: null });
  });
});

describe('requests to a local model server', () => {
  it("reach the daemon user's server and follow no redirect", async () => {
    await using server = await createModelServer();
    const fetcher = localFetch(ollamaAt(server.url));
    const version = await fetcher(`${server.url}/api/version`);
    const body = await version.json();
    const moved = await fetcher(`${server.url}/elsewhere`, {
      method: 'POST',
      body: '{"prompt":"private"}',
    });

    assert.deepEqual(body, { version: '0.13.5' });
    assert.equal(moved.status, 307);
    assert.deepEqual(
      server.requests.map(({ path }) => path),
      ['/api/version', '/elsewhere']
    );
  });

  it(
    "never reach another user's, whatever address of this machine is used",
    { skip: requiresServerOwner() },
    async t => {
      await using server = await createModelServer('0.0.0.0');
      runAsOtherUser(t);
      const others = Object.values(networkInterfaces())
        .flatMap(entries => entries ?? [])
        .filter(({ family, internal }) => family === 'IPv4' && !internal)
        .flatMap(({ address }) => [address, `[::ffff:${address}]`]);
      for (const host of [
        '127.0.0.1',
        'localhost',
        '0.0.0.0',
        '127.0.0.9',
        '[::ffff:127.0.0.1]',
        ...others,
      ]) {
        const url = `http://${host}:${server.port}`;
        const refused = { code: 'E_CONFLICT', message: /serverUser/ };
        await assert.rejects(
          localFetch(ollamaAt(url))(`${url}/api/tags`),
          refused
        );
        const problem = await serverProblem(ollamaAt(url));
        assert.match(problem ?? '', refused.message);
      }
      assert.deepEqual(server.requests, []);

      const any = ollamaAt(server.url, '*');
      const problem = await serverProblem(any);
      const answer = await localFetch(any)(`${server.url}/api/tags`);
      assert.equal(problem, null);
      assert.equal(answer.status, 200);
    }
  );

  it('need a server that answers before a CLI may connect by itself', async () => {
    const server = await createModelServer();
    const up = await serverProblem(ollamaAt(server.url));
    await server[Symbol.asyncDispose]();
    const down = await serverProblem(ollamaAt(server.url));

    assert.equal(up, null);
    assert.equal(down, `nothing answers at ${server.url}`);
  });

  it('take a server that hung up before it was looked at for down', async t => {
    await using server = await createModelServer();
    // What Node reads once the other end reset the connection.
    t.mock.method(
      /** @type {any} */ (Socket.prototype),
      '_getpeername',
      () => ({})
    );
    for (const serverUser of [undefined, '*']) {
      const problem = await serverProblem(ollamaAt(server.url, serverUser));
      assert.equal(problem, `nothing answers at ${server.url}`);
    }
  });

  it(
    'take a server that talks before it was asked for down, wherever it is',
    { skip: requiresServerOwner() },
    async t => {
      const server = createServer(socket => socket.write('hello'));
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const { port } = /** @type {AddressInfo} */ (server.address());
      const url = `http://127.0.0.1:${port}`;
      // Seen as a server on another machine, which needs no known owner.
      t.mock.method(
        /** @type {any} */ (Socket.prototype),
        '_getpeername',
        () => ({ address: '192.0.2.1', family: 'IPv4', port })
      );
      const problem = await serverProblem(ollamaAt(url));
      server.close();

      assert.equal(problem, `nothing answers at ${url}`);
    }
  );

  it(
    'never let a server through that resets every connection',
    { skip: requiresServerOwner() },
    async t => {
      const child = spawn(process.execPath, ['-e', HANGS_UP], {
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      try {
        const [port] = await once(child.stdout, 'data');
        runAsOtherUser(t);
        const seen = new Set();
        for (let look = 0; look < 200; look += 1) {
          const problem = await serverProblem(
            ollamaAt(`http://127.0.0.1:${port}`)
          );
          seen.add(problem);
        }
        assert.ok(!seen.has(null));
      } finally {
        child.kill('SIGKILL');
        await once(child, 'exit');
      }
    }
  );

  it('take the address of a server from one place, OpenCode too', async () => {
    const { ollama } = LOCAL_RUNTIMES;
    /**
     * @param {string} [url] - `providers.ollama.url`
     * @returns {string}
     */
    const urlOf = url => serverOf(ollama, { url }).url;
    assert.equal(urlOf(), 'http://127.0.0.1:11434');
    assert.equal(urlOf('http://localhost:11500'), 'http://127.0.0.1:11500');
    assert.equal(urlOf('http://gpu-box:11434'), 'http://gpu-box:11434');
    // The certificate is for the name.
    assert.equal(urlOf('https://localhost:11500'), 'https://localhost:11500');

    const providers = defaultSettings().providers;
    const settings = { ...providers.ollama, url: 'http://localhost:11500' };
    const adapter = createOllamaAdapter({
      fetch: async () => Response.json({ models: [] }),
    });
    const run = adapter.buildExec(
      buildOptions({
        settings,
        model: 'qwen3:8b',
        detected: { installed: true },
      })
    );
    const detected = await adapter.detect({
      settings: { ...settings, command: process.execPath },
      allProviders: { ...providers, opencode: { command: process.execPath } },
    });

    assert.match(
      run.env.OPENCODE_CONFIG_CONTENT ?? '',
      /"baseURL":"http:\/\/127\.0\.0\.1:11500/
    );
    assert.equal(detected.local?.url, 'http://127.0.0.1:11500');
  });

  it(
    'wait for a server to take the connection before they judge or use it',
    { skip: requiresServerOwner() },
    async () => {
      const child = spawn(process.execPath, ['-e', NEVER_ACCEPTS], {
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      try {
        const [port] = await once(child.stdout, 'data');
        const url = `http://127.0.0.1:${port}`;
        await assert.rejects(localFetch(ollamaAt(url))(`${url}/api/tags`), {
          code: 'E_UNAVAILABLE',
        });
        const problem = await serverProblem(ollamaAt(url));
        assert.equal(problem, `nothing answers at ${url}`);
      } finally {
        child.kill('SIGKILL');
        await once(child, 'exit');
      }
    }
  );

  it(
    "leave detection, the model list, pulls and removals without another user's server",
    { skip: requiresServerOwner() },
    async t => {
      await using server = await createModelServer();
      runAsOtherUser(t);
      const providers = defaultSettings().providers;
      const settings = { ...providers.ollama, url: server.url };
      const detected = await createOllamaAdapter().detect({
        settings: { ...settings, command: process.execPath },
        allProviders: { ...providers, opencode: { command: process.execPath } },
      });
      assert.equal(detected.local?.running, false);
      assert.match(detected.local?.refused ?? '', /serverUser/);
      assert.equal(detected.detail, detected.local?.refused);

      const manager = createModelManager({
        clock: { now: () => 1 },
        providers: async () => ({ ollama: settings }),
      });
      const request = /** @type {const} */ ({
        runtime: 'ollama',
        model: 'a:1b',
      });
      const { promise, resolve } = Promise.withResolvers();
      await manager.pull({ ...request, finished: async pull => resolve(pull) });
      const pull = await promise;
      const { runtimes } = await manager.list();
      await assert.rejects(manager.remove(request), { code: 'E_CONFLICT' });

      assert.match(String(pull.error), /serverUser/);
      assert.match(String(runtimes[0].error), /serverUser/);
      assert.deepEqual(server.requests, []);
    }
  );
});
