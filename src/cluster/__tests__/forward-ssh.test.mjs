import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { describe, it } from 'node:test';

import { runFilesDir } from '#sources/credentials.mjs';
import { tempDirectory } from '#test/temp.mjs';

import { explain, holdOnce, needsPerson } from '../forward-ssh.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */

const FORWARD = {
  id: 't_1',
  tokenId: 't_1',
  nodeId: null,
  name: 'gpu-box',
  target: {
    host: 'gpu-box.example',
    port: 22,
    user: 'me',
    hostKey: 'ssh-ed25519 AAAA',
  },
  publicKey: 'ssh-ed25519 AAAA vespiary-forward',
};

describe('why there is no SSH connection to a node', () => {
  /** @type {[string, RegExp, Record<string, unknown>, boolean][]} */
  const cases = [
    [
      'the primary has no ssh',
      /^This primary has no ssh/,
      { missing: true },
      false,
    ],
    ['it was up', /^The connection broke/, { ready: true }, false],
    [
      'nothing listens there',
      /^The machine does not answer the primary \(Connection refused\)\. Is it on, and can the primary open this address\?/,
      { stderr: 'ssh: connect to host h port 22: Connection refused\r\n' },
      false,
    ],
    [
      'ssh says nothing',
      /^The machine does not answer the primary\. Is it on/,
      {},
      false,
    ],
    [
      'the host key changed',
      /SSH key changed, so nothing was sent.*add it again over SSH and remove this node/,
      { stderr: 'Host key verification failed.\n' },
      true,
    ],
    [
      'the key is refused',
      /refused Vespiary's key.*authorized_keys file of me, or sshd/,
      { stderr: 'me@h: Permission denied (publickey).\n' },
      true,
    ],
    [
      'the port is taken, or sshd gives nobody one',
      /port 17700\. Something else there uses it, or its sshd allows no port forwarding \(AllowTcpForwarding/,
      { stderr: 'Error: remote port forwarding failed for listen port 1\n' },
      false,
    ],
  ];

  for (const [what, says, more, person] of cases) {
    it(`is said when ${what}${person ? ', which only a person can mend' : ''}`, () => {
      const outcome = { ready: false, stderr: '', missing: false, ...more };

      assert.match(explain(FORWARD, outcome), says);
      assert.equal(needsPerson(outcome), person);
    });
  }
});

describe('the key on disk', () => {
  it('goes also when ssh cannot start', async () => {
    await using home = await tempDirectory('vsp-forward-');
    const ctx = /** @type {ModuleContext} */ (
      /** @type {unknown} */ ({
        paths: { home: home.path },
        services: { forwards: { privateKey: async () => 'PRIVATE' } },
      })
    );
    // Node.js throws for it at once, as it does when memory runs out.
    const target = { ...FORWARD.target, host: 'gpu-box\0' };

    await assert.rejects(
      holdOnce(
        ctx,
        { ...FORWARD, target },
        {
          socket: '/run/x.sock',
          signal: AbortSignal.timeout(10_000),
          onReady: async () => {},
        }
      ),
      { code: 'ERR_INVALID_ARG_VALUE' }
    );

    const left = await readdir(runFilesDir(home.path));
    assert.deepEqual(left, []);
  });
});
