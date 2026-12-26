import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect, createServer, Server } from 'node:net';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { socketPath } from '#test/socket.mjs';
import { tempDirectory } from '#test/temp.mjs';

import { keepsPort } from '../isolation.mjs';
import { isPortRefused } from '../port-probe.mjs';
import { spawnLauncher, LAUNCHER_ENTRY } from './fixtures/agent-launcher.mjs';

const host = '127.0.0.1';

/** @import {ChildProcess} from 'node:child_process' */
/** @import {AddressInfo, Socket} from 'node:net' */
/**
 * @param {Server} server - One that listens on TCP
 * @returns {number}
 */
const portOf = server => /** @type {AddressInfo} */ (server.address()).port;

describe("whether jobs are kept from the daemon's port", () => {
  /** @type {Awaited<ReturnType<typeof tempDirectory>>} */
  let temp;
  /** Stands in for the daemon, which has the address. */
  const daemon = createServer(connection => connection.end('daemon'));
  let port = 0;

  before(async () => {
    temp = await tempDirectory('port-');
    daemon.listen(0, host);
    await once(daemon, 'listening');
    port = portOf(daemon);
  });

  after(async () => {
    daemon.close();
    await temp[Symbol.asyncDispose]();
  });

  /**
   * Who answers at the daemon's address.
   * @returns {Promise<string>}
   */
  const answer = async () => {
    const [text] = await once(connect(port, host).setEncoding('utf8'), 'data');

    return text;
  };

  /**
   * @param {string} name - The socket's name
   * @param {(connection: Socket) => void} serve - Answers
   * @returns {Promise<{ path: string; [Symbol.dispose]: () => undefined; }>}
   */
  const launcher = async (name, serve) => {
    const path = socketPath(temp.path, `${name}.sock`);
    const server = createServer(serve);
    server.listen(path);
    await once(server, 'listening');

    return { path, [Symbol.dispose]: () => void server.close() };
  };

  it('tells an address in use from a refused one, and leaves it to the daemon', async t => {
    const inUse = await isPortRefused({ host, port });
    assert.equal(inUse, false);
    const text = await answer();
    assert.equal(text, 'daemon');

    // What the system says under the unit's rule, to a user without the right
    // to low ports, and without that address.
    for (const [code, expected] of /** @type {const} */ ([
      ['EPERM', true],
      ['EACCES', true],
      ['EADDRNOTAVAIL', null],
    ])) {
      const listen = t.mock.method(
        Server.prototype,
        'listen',
        /** @this {Server} */
        function () {
          const error = Object.assign(new Error(`listen ${code}`), { code });
          process.nextTick(() => this.emit('error', error));
        }
      );
      const refused = await isPortRefused({ host, port });
      listen.mock.restore();
      assert.equal(refused, expected, code);
    }
  });

  it('does not take an address that nobody has for one that jobs can have', async () => {
    const free = createServer().listen(0, host);
    await once(free, 'listening');
    const gone = portOf(free);
    free.close();
    await once(free, 'close');
    const refused = await isPortRefused({ host, port: gone });
    assert.equal(refused, null);
    await assert.rejects(once(connect(gone, host), 'connect'), {
      code: 'ECONNREFUSED',
    });
  });

  const skip = process.platform === 'win32' && 'no agent user on Windows';

  it(
    'asks an instance of the agent unit, which ends at once',
    { skip },
    async () => {
      /** @type {ChildProcess[]} */
      const instances = [];
      using started = await launcher('unit', connection => {
        const instance = spawnLauncher(
          connection,
          [LAUNCHER_ENTRY, temp.path],
          'inherit'
        );
        instances.push(instance);
        instance.once('spawn', () => connection.destroy());
      });
      const kept = await keepsPort(started.path, `http://${host}:${port}`);
      assert.equal(kept, false);
      const [instance] = instances;
      assert.ok(instance);
      if (instance.exitCode === null) {
        await once(instance, 'exit', { signal: AbortSignal.timeout(5000) });
      }
      assert.equal(instance.exitCode, 0);
      assert.equal(instances.length, 1);
    }
  );

  it(
    'says nothing without a launcher, an answer in time or an IP address',
    { skip },
    async () => {
      const url = `http://${host}:${port}`;
      const missing = await keepsPort(join(temp.path, 'none.sock'), url);
      assert.equal(missing, null);

      let asked = 0;
      using silent = await launcher('silent', connection => {
        asked += 1;
        connection.on('error', () => {});
      });
      const late = await keepsPort(silent.path, url, { timeoutMs: 100 });
      assert.equal(late, null);
      const named = await keepsPort(silent.path, `http://box.lan:${port}`);
      assert.equal(named, null);
      assert.equal(asked, 1);

      using older = await launcher('older', connection => connection.destroy());
      const unknown = await keepsPort(older.path, url);
      assert.equal(unknown, null);
    }
  );
});
