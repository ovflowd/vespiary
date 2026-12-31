import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { connect } from 'node:net';
import { it } from 'node:test';

import { runCommand } from '#core/process.mjs';
import { createTestServices } from '#test/services.mjs';

/** @param {string[]} args - Of Git
 * @returns {ReturnType<typeof runCommand>} How it ended */
const git = (...args) => runCommand('git', args);

it('refuses what waits for another machine inside a transaction', async () => {
  await using t = await createTestServices();
  const { kv } = t.services;
  /** @type {[string, () => unknown][]} */
  const waits = [
    ['git fetch', () => git('-C', '/nowhere', '-c', 'a.b=c', 'fetch', 'x')],
    ['git push', () => git('--no-pager', 'push', 'origin')],
    [
      'git in a jail',
      () => runCommand('/bin/env', ['A=1', '/usr/bin/git', 'ls-remote', 'x']),
    ],
    ['a file server', () => spawn('/opt/bin/sftp', ['-b', '-', 'nas'])],
    ['a model or a host', () => connect(9, '127.0.0.1')],
    ['fetch', () => fetch('http://127.0.0.1:59999/')],
  ];

  for (const [what, wait] of waits) {
    await assert.rejects(
      kv.transaction(async () => {
        await wait();
      }),
      error =>
        /inside a store transaction/.test(
          `${error} ${/** @type {Error} */ (error).cause}`
        ),
      what
    );
  }

  const local = await kv.transaction(() => git('--version'));
  assert.equal(local.code, 0);
});
