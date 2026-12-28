import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, Server } from 'node:net';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { serveAgentRequest } from '#executor/isolation.mjs';
import { socketPath } from '#test/socket.mjs';
import { tempDirectory } from '#test/temp.mjs';

import { agentPortCheck } from '../agent-port.mjs';

/** @import { Check } from '../../types.d.ts' */
/** @import { AddressInfo } from 'node:net' */
/** @import { BootstrapConfig } from '#config/types.d.ts' */

const skip = process.platform === 'win32' && 'no agent user on Windows';

describe("the daemon's port and jobs", () => {
  /** @type {Awaited<ReturnType<typeof tempDirectory>>} */
  let temp;
  const daemon = createServer();
  // Answers as an instance of the agent unit does.
  const launcher = createServer({ allowHalfOpen: true }, socket => {
    void serveAgentRequest({ home: temp.path, socket });
  });
  let agentSocket = '';
  let port = 0;

  before(async () => {
    temp = await tempDirectory('agent-port-');
    agentSocket = socketPath(temp.path, 'launch.sock');
    daemon.listen(0, '127.0.0.1');
    await once(daemon, 'listening');
    port = /** @type {AddressInfo} */ (daemon.address()).port;
    if (!skip) {
      launcher.listen(agentSocket);
      await once(launcher, 'listening');
    }
  });

  after(async () => {
    await daemon[Symbol.asyncDispose]();
    if (!skip) {
      await launcher[Symbol.asyncDispose]();
    }
    await temp[Symbol.asyncDispose]();
  });

  /**
   * @param {{ host?: string, port?: number, agentUser?: string | null, agentSocket?: string }} [options]
   * - What differs from a daemon with an agent user
   * @returns {Promise<Check>}
   */
  const check = (options = {}) => {
    const config = {
      listen: { host: options.host ?? '127.0.0.1', port: options.port ?? port },
      executor: {
        agentUser:
          options.agentUser === undefined ? 'agent' : options.agentUser,
        agentSocket: options.agentSocket ?? agentSocket,
      },
    };
    return agentPortCheck(
      /** @type {BootstrapConfig} */ (/** @type {unknown} */ (config))
    );
  };

  it(
    'warns where jobs can listen on it, and never fails for it',
    { skip },
    async () => {
      const open = await check();
      assert.equal(open.status, 'warn');
      assert.match(open.detail, /Avoid localhost on this machine/);
      assert.match(open.detail, /SSH tunnel.*HTTPS reverse proxy/);
      assert.match(
        open.detail,
        /where systemd supports SocketBindDeny=.*install service --systemd-system/
      );
      const name = await check({ host: 'localhost' });
      assert.equal(name.status, 'warn');
    }
  );

  it('reports a bind refusal for new jobs only', { skip }, async t => {
    // Low ports can be available to unprivileged users in containers.
    t.mock.method(
      Server.prototype,
      'listen',
      /** @this {Server} */ function () {
        const error = Object.assign(new Error('listen EACCES'), {
          code: 'EACCES',
        });
        process.nextTick(() => this.emit('error', error));
      }
    );
    const kept = await check();
    assert.equal(kept.status, 'ok');
    assert.match(kept.detail, /^the unit of a new job is kept from it\./);
    assert.match(kept.detail, /Older jobs and Docker for jobs are not asked$/);
  });

  it(
    'says why where it does not ask, and that jobs have it without an agent user',
    { skip },
    async () => {
      for (const [options, expected] of /** @type {const} */ ([
        [{ agentUser: null }, /^not checked: .* nothing keeps them from it$/],
        [{ host: '::' }, /^no job could take it: the daemon has it /],
        [{ host: '::', agentUser: null }, /^no job could take it: /],
        [{ port: 0 }, /^not checked: listen\.port is 0, /],
        [{ host: 'box.lan' }, /^not checked: listen\.host is a name, /],
        [
          { agentSocket: join(temp.path, 'none.sock') },
          /^the agent unit did not say$/,
        ],
      ])) {
        const { status, detail } = await check(options);
        assert.equal(status, 'skip', detail);
        assert.match(detail, expected);
      }
      const without = await agentPortCheck(null);
      assert.equal(without.status, 'skip');
      assert.equal(without.detail, 'not checked without a config');
    }
  );
});
