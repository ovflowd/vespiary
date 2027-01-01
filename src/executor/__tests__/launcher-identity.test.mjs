import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { socketPath } from '#test/socket.mjs';
import { tempDirectory } from '#test/temp.mjs';

import { requestAgent, serveAgentRequest } from '../isolation.mjs';

/** @type {Awaited<ReturnType<typeof tempDirectory>>} */
let temp;
/** @type {string} */
let home;

before(async () => {
  temp = await tempDirectory('vsp-identity-');
  home = join(temp.path, 'home');
  await mkdir(join(home, '.local'), { recursive: true });
  await writeFile(join(home, 'made-up.key'), 'x');
});
after(async () => {
  await chmod(home, 0o700);
  await temp.remove();
});

/** @returns {ReturnType<typeof requestAgent>} What a launcher here answers */
const ask = async () => {
  const path = socketPath(temp.path, 'launcher.sock');
  const server = createServer(connection => {
    void serveAgentRequest({
      home,
      socket: connection,
      env: { PATH: join(home, '.local') },
    });
  });
  server.listen(path);
  await once(server, 'listening');
  try {
    const reply = await requestAgent(path, { op: 'identity' });

    return reply;
  } finally {
    server.close();
  }
};

describe(
  'a launcher asked what its user has',
  { skip: !process.getuid || process.getuid() === 0 },
  () => {
    it('names its groups, what the data directory shows and what it can write', async () => {
      const { uid, identity } = await ask();
      assert.equal(uid, process.getuid?.());
      assert.equal(identity?.gid, process.getgid?.());
      assert.deepEqual(identity?.groups, process.getgroups?.());
      assert.deepEqual(identity?.shown, ['.local', 'made-up.key']);
      for (const path of [home, join(home, '.local')]) {
        assert.ok(identity?.writable.includes(path), path);
      }
    });

    it('names nothing as writable that it may not change', async () => {
      await chmod(join(home, '.local'), 0o500);
      await chmod(join(home, 'made-up.key'), 0o400);
      await chmod(home, 0o100);
      const reply = await ask();
      await chmod(home, 0o700);
      await chmod(join(home, '.local'), 0o700);
      assert.equal(reply.identity?.shown, null);
      assert.ok(!reply.identity?.writable.includes(home));
      assert.ok(!reply.identity?.writable.includes(join(home, '.local')));
    });
  }
);
