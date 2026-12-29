import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { it } from 'node:test';

import { runCommand } from '#core/process.mjs';
import { reviewSandbox } from '#test/bubblewrap.mjs';
import { socketDirectory } from '#test/temp.mjs';

import { restrictWrites, socketFolders } from '../sandbox-probe.mjs';

it(`leaves no socket of a program outside to connect to`, async t => {
  const works = await reviewSandbox(t);
  if (!works) {
    return;
  }
  await using dir = await socketDirectory(
    's-',
    join(`tmux-${process.getuid?.()}`, 's')
  );
  const run = join(dir.path, 'run');
  const tmux = join(dir.path, `tmux-${process.getuid?.()}`);
  const sockets = [];
  for (const folder of [run, tmux]) {
    await mkdir(folder);
    const server = createServer();
    t.after(() => server.close());
    server.listen(join(folder, 's'));
    await once(server, 'listening');
    sockets.push(join(folder, 's'));
  }
  const hidden = await socketFolders(run, { TMUX_TMPDIR: dir.path });
  const script = `for (const path of ${JSON.stringify(sockets)}) {
  const socket = require('node:net').connect(path);
  socket.once('connect', () => { console.log('connected'); socket.destroy(); });
  socket.once('error', error => console.log(error.code));
}`;
  const argv = [process.execPath, '-e', script];
  const open = await runCommand('bwrap', restrictWrites([], argv));
  assert.equal(open.stdout, 'connected\nconnected\n', open.stderr);
  const closed = await runCommand(
    'bwrap',
    restrictWrites([], argv, { hidden })
  );
  assert.equal(closed.stdout, 'ENOENT\nENOENT\n', closed.stderr);
});
