import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { FILE_LIMITS } from '#cluster/files/constants.mjs';
import { createClusterModule } from '#cluster/index.mjs';
import { startTestDaemon } from '#test/daemon.mjs';

import { cli, tempDir } from './fixtures/cli.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

/** @type {TestDaemon} */
let d;
/** @type {string} */
let dir;
/** @type {Record<string, string>} */
let env;
/** @type {() => Promise<void>} */
let cleanup;

before(async () => {
  const temp = await tempDir();

  ({ dir, cleanup } = temp);

  for (const name of ['Outbox', 'Inbox', 'work']) {
    await mkdir(join(dir, name));
  }

  await writeFile(join(dir, 'Outbox', 'scan.txt'), 'scanned');
  d = await startTestDaemon({
    files: {
      roots: [
        { name: 'outbox', path: join(dir, 'Outbox'), mode: 'outbox' },
        { name: 'inbox', path: join(dir, 'Inbox'), mode: 'inbox' },
      ],
      deny: [],
      limits: { ...FILE_LIMITS },
    },
    modules: [createClusterModule()],
  });
  await d.services.nodes.setCapabilities(
    d.daemon.ctx.nodeId,
    { enable: ['files'], disable: [] },
    { by: 'test' }
  );
  env = { VESPIARY_SOCKET: d.socket };
});

after(async () => {
  await d.stop();
  await cleanup();
});

describe('vespiary nodes files', () => {
  it('lists the nodes that share and their roots', async () => {
    const list = await cli(['nodes', 'files', 'list'], { env });

    assert.equal(list.code, 0, list.stderr);
    assert.match(list.stdout, /outbox \[outbox\], inbox \[inbox\]/);

    const roots = await cli(['nodes', 'files', 'roots', d.daemon.ctx.nodeId], {
      env,
    });

    assert.equal(roots.code, 0, roots.stderr);
    assert.match(roots.stdout, /outboxFetch/);
  });

  it('lists, stats and fetches without overwriting', async () => {
    const node = d.daemon.ctx.nodeId;
    const ls = await cli(['nodes', 'files', 'ls', node, 'outbox', '--json'], {
      env,
    });

    assert.equal(ls.code, 0, ls.stderr);
    assert.deepEqual(
      ls.json().entries.map((/** @type {any} */ e) => e.path),
      ['scan.txt']
    );

    const stat = await cli(
      [
        'nodes',
        'files',
        'stat',
        node,
        'outbox',
        'scan.txt',
        '--hash',
        '--json',
      ],
      { env }
    );

    assert.equal(stat.json().size, 7);

    const cwd = join(dir, 'work');
    const fetched = await cli(
      ['nodes', 'files', 'fetch', node, 'outbox', 'scan.txt'],
      {
        env,
        cwd,
      }
    );

    assert.equal(fetched.code, 0, fetched.stderr);

    const copy = await readFile(join(cwd, 'scan.txt'), 'utf8');

    assert.equal(copy, 'scanned');

    const again = await cli(
      ['nodes', 'files', 'fetch', node, 'outbox', 'scan.txt'],
      {
        env,
        cwd,
      }
    );

    assert.notEqual(again.code, 0, 'an existing file is never overwritten');

    const piped = await cli(
      ['nodes', 'files', 'fetch', node, 'outbox', 'scan.txt', '-o', '-'],
      { env }
    );

    assert.equal(piped.stdout, 'scanned');

    const missing = await cli(
      ['nodes', 'files', 'fetch', node, 'outbox', 'nope.txt', '-o', '-'],
      { env }
    );

    assert.notEqual(missing.code, 0);
    assert.match(missing.stderr, /does not exist/);
  });

  it('drops a file and narrows the policy', async () => {
    const node = d.daemon.ctx.nodeId;

    await writeFile(join(dir, 'work', 'note.md'), '# hi');

    const put = await cli(
      ['nodes', 'files', 'put', node, 'inbox', 'note.md', '--name', 'hi.md'],
      { env, cwd: join(dir, 'work') }
    );

    assert.equal(put.code, 0, put.stderr);
    assert.match(put.stdout, /waits on .* until someone there accepts it/);

    const held = await cli(['nodes', 'files', 'held', '--json'], { env });

    assert.equal(held.code, 0, held.stderr);
    const [hold] = held.json().holds;

    assert.equal(hold.path, 'hi.md');

    const table = await cli(['nodes', 'files', 'held'], { env });

    assert.match(table.stdout, /drop/);

    const accept = await cli(['nodes', 'files', 'accept', hold.id], { env });

    assert.equal(accept.code, 0, accept.stderr);
    assert.match(accept.stdout, /accepted drop hi\.md/);

    const landed = await readFile(join(dir, 'Inbox', 'hi.md'), 'utf8');

    assert.equal(landed, '# hi');

    const reject = await cli(['nodes', 'files', 'reject', hold.id], { env });

    assert.notEqual(reject.code, 0, 'a hold is decided once');

    const queue = await cli(['nodes', 'files', 'queue', node], { env });

    assert.equal(queue.code, 0, queue.stderr);
    assert.match(queue.stdout + queue.stderr, /nothing queued/);

    const unqueue = await cli(
      ['nodes', 'files', 'unqueue', node, 'nosuchqueuedrop0'],
      { env }
    );

    assert.notEqual(unqueue.code, 0);

    const policy = await cli(
      [
        'nodes',
        'files',
        'policy',
        node,
        '--outbox-fetch',
        'ask',
        '--disabled-roots',
        'inbox',
        '--queue-while-asleep',
        'off',
        '--json',
      ],
      { env }
    );

    assert.equal(policy.code, 0, policy.stderr);
    assert.deepEqual(policy.json(), {
      readFetch: 'ask',
      outboxFetch: 'ask',
      writes: 'ask',
      disabledRoots: ['inbox'],
      queueWhileAsleep: false,
    });

    const shown = await cli(['nodes', 'files', 'policy', node, '--json'], {
      env,
    });

    assert.deepEqual(shown.json().disabledRoots, ['inbox']);

    const cleared = await cli(
      ['nodes', 'files', 'policy', node, '--disabled-roots', 'none', '--json'],
      { env }
    );

    assert.deepEqual(cleared.json().disabledRoots, []);

    const bad = await cli(
      ['nodes', 'files', 'policy', node, '--writes', 'auto'],
      {
        env,
      }
    );

    assert.notEqual(bad.code, 0);
  });
});
