import assert from 'node:assert/strict';
import { it, mock } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import * as threads from 'node:worker_threads';

import { loadBootstrapConfig } from '#config/bootstrap.mjs';
import { pathExists } from '#core/file-entry.mjs';
import { createLogger } from '#core/logger.mjs';
import { SQLITE_READERS } from '#store/constants.mjs';
import { tempDaemonHome } from '#test/daemon-home.mjs';

/** @type {WatchedWorker[]} */
const started = [];

/** Remembers each thread, so the test can end one. */
class WatchedWorker extends threads.Worker {
  /** @param {ConstructorParameters<typeof threads.Worker>} args - As given */
  constructor(...args) {
    super(...args);
    /** Whether what it is asked no longer reaches it, as when it hangs. */
    this.deaf = false;
    started.push(this);
  }

  /** @param {Parameters<threads.Worker['postMessage']>} args - As given */
  postMessage(...args) {
    if (!this.deaf) {
      super.postMessage(...args);
    }
  }
}

mock.module('node:worker_threads', {
  namedExports: { ...threads, Worker: WatchedWorker },
});

const { startDaemon } = await import('../daemon.mjs');

it('stops with a failure when a thread of its store ends', async t => {
  await using home = await tempDaemonHome();
  const env = {
    VESPIARY_HOME: home.path,
    VESPIARY_LISTEN_PORT: '0',
    VESPIARY_SOCKET: home.socket,
  };
  const config = await loadBootstrapConfig({ env });
  const log = createLogger({ level: 'silent' });
  const fatal = mock.method(log, 'fatal');
  /** @type {PromiseWithResolvers<number>} */
  const ended = Promise.withResolvers();
  const daemon = await startDaemon({
    env,
    config,
    log,
    modules: [],
    handleSignals: false,
    exit: ended.resolve,
  });

  assert.equal(started.length, SQLITE_READERS + 2);
  const [writer] = started;
  assert.ok(writer);
  // Also when an assertion fails, or the hanging daemon keeps the test alive.
  t.after(() => writer.terminate());
  writer.deaf = true;
  const saved = daemon.ctx.services.kv.set('test', 'one', 1);
  const refused = assert.rejects(saved, /a database thread ended/);
  await setImmediate();
  void writer.terminate();
  await refused;

  const code = await ended.promise;
  const left = await pathExists(daemon.ctx.paths.pidfile);

  assert.equal(code, 1);
  assert.equal(left, false);
  const [logged] = fatal.mock.calls[0]?.arguments ?? [];
  assert.match(
    String(/** @type {{ err?: Error }} */ (logged).err),
    /a database thread ended/
  );
  await assert.rejects(fetch(`${daemon.url}/healthz`));
});
