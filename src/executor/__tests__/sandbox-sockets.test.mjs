import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, relative } from 'node:path';
import { it } from 'node:test';

import { runCommand } from '#core/process.mjs';
import { reviewSandboxMode } from '#test/bubblewrap.mjs';
import { socketPath } from '#test/socket.mjs';
import { tempDirectory } from '#test/temp.mjs';

import { restrictWrites, socketFolders } from '../sandbox-probe.mjs';

for (const proc of /** @type {const} */ (['mount', 'empty'])) {
  it(`leaves no socket of a program outside to connect to (${proc})`, async t => {
    const works = await reviewSandboxMode(t, proc);
    if (!works) {
      return;
    }
    await using dir = await tempDirectory('s-');
    const run = join(dir.path, 'run');
    const tmux = join(dir.path, `tmux-${process.getuid?.()}`);
    const sockets = [];
    for (const folder of [run, tmux]) {
      await mkdir(folder);
      const server = createServer();
      t.after(() => server.close());
      server.listen(socketPath(folder, 's'));
      await once(server, 'listening');
      sockets.push(relative(dir.path, join(folder, 's')));
    }
    const hidden = await socketFolders(run, { TMUX_TMPDIR: dir.path });
    const script = `for (const path of ${JSON.stringify(sockets)}) {
  const socket = require('node:net').connect(path);
  socket.once('connect', () => { console.log('connected'); socket.destroy(); });
  socket.once('error', error => console.log(error.code));
}`;
    const argv = [process.execPath, '-e', script];
    const open = await runCommand('bwrap', restrictWrites([], argv, { proc }), {
      cwd: dir.path,
    });
    assert.equal(open.code, 0, open.stderr);
    assert.equal(open.stdout, 'connected\nconnected\n', open.stderr);
    const closed = await runCommand(
      'bwrap',
      restrictWrites([], argv, { proc, hidden }),
      { cwd: dir.path }
    );
    assert.equal(closed.code, 0, closed.stderr);
    assert.equal(closed.stdout, 'ENOENT\nENOENT\n', closed.stderr);
  });
}
