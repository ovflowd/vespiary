/**
 * A process with a store, run with `stuck-preload.mjs`: it hangs a thread as
 * told, or keeps one busy for longer than a hanging one would be given. It is
 * a program of its own, which ends itself as the daemon's does.
 */
/* oxlint-disable unicorn/no-process-exit */
import { setTimeout as delay } from 'node:timers/promises';

import { loadBootstrapConfig } from '#config/bootstrap.mjs';
import { createLogger } from '#core/logger.mjs';
import { startDaemon } from '#src/daemon.mjs';
import { UNLIMITED } from '#store/constants.mjs';
import { openStore } from '#store/index.mjs';
import { readForPage } from '#store/page-reads.mjs';

import { arm } from './stuck-preload.mjs';

const [, , scenario = '', path = '', words = ''] = process.argv;

/**
 * @param {string} line - What the test reads
 * @returns {boolean} Whether it went out at once
 */
const say = line => process.stdout.write(`${line}\n`);

/** @returns {Promise<void>} A daemon whose writer gets stuck */
const daemon = async () => {
  const config = await loadBootstrapConfig({ env: process.env });
  const started = await startDaemon({
    env: process.env,
    config,
    log: createLogger({ level: 'fatal' }),
    modules: [],
    exit: code => process.exit(code),
  });
  arm();
  const saved = started.ctx.services.kv.set('test', words, 1);
  say('hanging');

  if (scenario !== 'daemon') {
    process.kill(process.pid, 'SIGTERM');
  }

  if (scenario === 'daemon-twice') {
    // Two signals at once can arrive as one.
    await delay(100);
    process.kill(process.pid, 'SIGTERM');
  }

  // Refused once the thread is given up, as for a request. The daemon goes on
  // with its stop.
  await saved.catch(() => say('refused'));
};

/** @returns {Promise<void>} A store one of whose threads gets stuck */
const hang = async () => {
  const store = openStore({
    driver: 'sqlite',
    path,
    readers: 3,
    onFailure: error => {
      say(error.message);

      if (scenario !== 'drain') {
        process.exit(1);
      }
    },
  });
  await store.get('SELECT 1');
  arm();
  const sql = `SELECT 1 /* ${words} */`;
  const stuck =
    scenario === 'reader' ? readForPage(() => store.get(sql)) : store.get(sql);
  say('hanging');

  // As a daemon that stops: nothing calls exit, and the loop runs out.
  if (scenario === 'drain') {
    await Promise.allSettled([stuck, store.close()]);
    say('closed');

    return;
  }

  await stuck;
};

/** @returns {Promise<void>} Long work that is wanted */
const busy = async () => {
  const store = openStore({
    driver: 'sqlite',
    path,
    readers: 3,
    onFailure: error => {
      say(error.message);
      process.exit(3);
    },
  });
  await store.get('SELECT 1');
  arm();
  await store.tx(
    db => db.get('SELECT 1 /* planted slow migration */'),
    UNLIMITED
  );
  say('migrated');
  await store.exec('VACUUM');
  say('rewritten');
  await store.backup(`${path}.copy`);
  say('copied');
  // Each below what a hanging thread is given, together far above it.
  await Promise.all(
    Array.from({ length: 40 }, () =>
      store.run('UPDATE t SET v = v + 1 /* planted brief */')
    )
  );
  say('queued');
  await store.close();
};

if (scenario.startsWith('daemon')) {
  await daemon();
} else if (scenario === 'busy') {
  await busy();
} else {
  await hang();
}
