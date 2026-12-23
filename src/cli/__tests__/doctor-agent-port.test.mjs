import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { serveAgentRequest } from '#executor/isolation.mjs';
import { socketPath } from '#test/socket.mjs';
import { tempDirectory } from '#test/temp.mjs';

import { agentPortCheck } from '../doctor/agent-port.mjs';
import { renderAgentUnits } from '../systemd.mjs';

/** @import { BootstrapConfig } from '#config/types.d.ts' */

const root = process.getuid?.() === 0;
const skip = process.platform === 'win32' && 'no agent user on Windows';

/** @param {string | undefined} unit - The text of one */
const rules = (unit = '') => unit.match(/^SocketBind.*$/gm);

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
    port = /** @type {import('node:net').AddressInfo} */ (daemon.address())
      .port;
    if (!skip) {
      launcher.listen(agentSocket);
      await once(launcher, 'listening');
    }
  });

  after(async () => {
    daemon.close();
    launcher.close();
    await temp[Symbol.asyncDispose]();
  });

  /**
   * @param {{ host?: string, port?: number, agentUser?: string | null, agentSocket?: string }} [options]
   * - What differs from a daemon with an agent user
   */
  const check = async (options = {}) => {
    const config = {
      listen: { host: options.host ?? '127.0.0.1', port: options.port ?? port },
      executor: {
        agentUser: options.agentUser === undefined ? 'agent' : null,
        agentSocket: options.agentSocket ?? agentSocket,
      },
    };
    const found = await agentPortCheck(
      /** @type {BootstrapConfig} */ (/** @type {unknown} */ (config))
    );

    return found;
  };

  it(
    'warns where jobs can listen on it, and never fails for it',
    { skip },
    async () => {
      const open = await check();
      assert.equal(open.status, 'warn');
      assert.match(open.detail, /install service --systemd-system/);
      const name = await check({ host: 'localhost' });
      assert.equal(name.status, 'warn');
      if (!root) {
        // Refused to this user as well, by the system.
        const kept = await check({ port: 1 });
        assert.equal(kept.status, 'ok');
        // It asked the unit of a job that starts now, and nothing else.
        assert.match(kept.detail, /^the unit of a new job is kept from it\./);
        assert.match(
          kept.detail,
          /Older jobs and Docker for jobs are not asked$/
        );
      }
    }
  );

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

  it('is refused in the agent unit, at every address', async () => {
    const options = {
      home: '/var/lib/vespiary',
      user: 'vespiary',
      group: 'vespiary',
      userHome: '/var/lib/vespiary',
    };
    for (const [listening, expected] of /** @type {const} */ ([
      [7700, ['SocketBindDeny=7700']],
      [8443, ['SocketBindDeny=8443']],
      [0, null],
    ])) {
      const units = renderAgentUnits({ ...options, port: listening });
      const found = rules(units['vespiary-agent@.service']);
      assert.deepEqual(found, expected, String(listening));
    }
    const shipped = await readFile(
      join(
        import.meta.dirname,
        '../../../deploy/systemd/vespiary-agent@.service'
      ),
      'utf8'
    );
    assert.deepEqual(rules(shipped), ['SocketBindDeny=7700']);
  });
});
