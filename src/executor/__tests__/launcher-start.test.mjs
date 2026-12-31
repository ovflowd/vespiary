import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempDisposable, readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { CLI_ENTRY } from '#core/shell.mjs';
import { socketPath } from '#test/socket.mjs';

import { requestAgent } from '../isolation.mjs';
import { spawnLauncher } from './fixtures/agent-launcher.mjs';

/** The agent unit's command. */
const LAUNCHER = [CLI_ENTRY, 'exec-wrapper', '--socket'];
const env = { PATH: process.env.PATH ?? '' };

/**
 * Starts the agent launcher as its socket unit does, once per connection.
 *
 * @param {string} home - Vespiary's home
 * @param {string[]} args - What node runs
 * @param {AsyncDisposableStack} stack - Closes the socket
 * @returns {Promise<string>} The socket
 */
const listen = async (home, args, stack) => {
  const socket = socketPath(home, 'launch.sock');
  const server = createServer(connection => {
    const child = spawnLauncher(connection, args, 'inherit', {
      env: { ...env, VESPIARY_HOME: home },
    });
    child.once('spawn', () => connection.destroy());
  });
  stack.defer(() => void server.close());
  server.listen(socket);
  await once(server, 'listening');

  return socket;
};

it('answers the daemon before it loads the wrapper or the commands of the CLI', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-answer-'));
  await using stack = new AsyncDisposableStack();
  const log = join(dir.path, 'loaded');
  const preload = `import { appendFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
registerHooks({
  load(url, context, next) {
    appendFileSync(${JSON.stringify(log)}, url + '\\n');
    return next(url, context);
  },
});`;
  const socket = await listen(
    dir.path,
    ['--import', `data:text/javascript,${encodeURIComponent(preload)}`].concat(
      LAUNCHER
    ),
    stack
  );
  const reply = await requestAgent(socket, { op: 'probe' });
  assert.equal(reply.uid, process.getuid?.() ?? null);
  const loaded = await readFile(log, 'utf8');
  assert.match(loaded, /\/executor\/isolation\.mjs$/m);
  assert.doesNotMatch(
    loaded,
    /\/executor\/wrapper\.mjs$|\/src\/cli\/|commander/m
  );
});
