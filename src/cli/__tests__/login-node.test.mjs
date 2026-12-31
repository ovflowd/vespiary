import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { joinSatellite, loginAccount, startPrimary } from '#test/node-pair.mjs';
import { waitUntil } from '#test/wait.mjs';

import { cli } from './fixtures/cli.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { CliResult } from './fixtures/cli.mjs' */

/** @type {TestDaemon} */
let primary;
/** @type {TestDaemon} */
let node;

before(async () => {
  const cluster = await startPrimary();
  primary = cluster.primary;
  ({ node } = await joinSatellite(cluster, { name: 'gpu-box' }));
});

after(async () => {
  await node?.stop();
  await primary?.stop();
});

/**
 * Runs the CLI against the primary.
 *
 * @param {string[]} args - The arguments
 * @param {{ stdin?: string, onStdout?: (text: string) => void }} [options] -
 * What to put on stdin and who watches stdout
 * @returns {Promise<CliResult>} The command's result.
 */
const run = (args, options = {}) =>
  cli(args, { env: { VESPIARY_SOCKET: primary.socket }, ...options });

describe('vespiary accounts login --node', () => {
  it('shows the link and code of the node and signs it in there', async () => {
    const account = await loginAccount(primary, 'codex');
    let printed = '';
    const result = await run(
      ['accounts', 'login', 'codex/default', '--node', 'gpu-box'],
      {
        onStdout: text => {
          printed += text;
          if (printed.includes('ABCD-12345')) {
            void writeFile(
              join(node.home, 'accounts', account.id, 'approved'),
              ''
            );
          }
        },
      }
    );
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Signing \S+ in on gpu-box \(device\)/);
    assert.match(result.stdout, /https:\/\/auth\.openai\.com\/codex\/device/);
    assert.match(result.stdout, /is signed in on gpu-box/);
    const rows = await node.services.accounts.list();
    assert.deepEqual(
      rows.map(row => row.id),
      [account.id]
    );
  });

  it('takes the pasted code', async () => {
    await loginAccount(primary, 'claude');
    const result = await run(
      ['accounts', 'login', 'claude/default', '--node', 'gpu-box', '--json'],
      { stdin: 'good-code#state\n' }
    );
    assert.equal(result.code, 0, result.stderr);
    const session = result.json();
    assert.equal(session.state, 'done');
    assert.equal(session.node.name, 'gpu-box');
  });

  it('takes no empty node for this one', async () => {
    await loginAccount(primary, 'codex', { label: 'unset' });
    for (const flag of [[], ['--cancel']]) {
      const args = ['accounts', 'login', 'codex/unset', '--node', '', ...flag];
      const result = await run(args);
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /invalid request.*at node/);
    }
  });

  it('cancels the sign-in running on the node, and prints no command for it', async () => {
    const account = await loginAccount(primary, 'codex', { label: 'held' });
    const admin = await primary.services.tokens.create({
      label: 'held',
      role: 'admin',
    });
    const started = await primary.httpFetch(
      `/api/v1/accounts/${account.id}/login`,
      {
        method: 'POST',
        token: admin.token,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ node: 'gpu-box' }),
      }
    );
    assert.equal(started.status, 201);
    const target = ['accounts', 'login', 'codex/held', '--node', 'gpu-box'];
    const blocked = await run(target);
    assert.notEqual(blocked.code, 0);
    assert.match(blocked.stderr, /--node gpu-box --cancel/);

    const cancelled = await run([...target, '--cancel']);
    assert.equal(cancelled.code, 0, cancelled.stderr);
    assert.match(cancelled.stdout, /cancelled the sign-in of \S+ on gpu-box/);
    await waitUntil(
      async () => {
        const rows = await node.services.accounts.list();

        return rows.every(row => row.id !== account.id);
      },
      { what: 'nothing left on the node' }
    );

    const printed = await run([...target, '--print']);
    assert.notEqual(printed.code, 0);
    assert.match(printed.stderr, /--print/);
  });
});
