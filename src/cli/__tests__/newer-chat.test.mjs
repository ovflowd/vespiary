import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { createAuthModule } from '#api/auth/index.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { storedChat, storeNewerChat } from '#test/newer-chat.mjs';

import { cli, tempDir } from './fixtures/cli.mjs';

/** @import { CliResult } from './fixtures/cli.mjs' */
/** @import { TestDaemon } from '#test/types.d.ts' */

/**
 * An unattended `init` that adds a channel, as the Coder templates run at
 * every start.
 *
 * @param {string} home - The node's home
 * @returns {string[]} The command
 */
const init = home => [
  'init',
  '--accept-terms',
  '--non-interactive',
  '--home',
  home,
  '--listen',
  '127.0.0.1:0',
  '--service',
  'none',
  '--name',
  'Hive',
  '--whatsapp',
  '--json',
];

describe('chat settings of a newer version', () => {
  /** @type {TestDaemon} */
  let d;
  /** @type {string} */
  let db;
  /** @type {string} */
  let stored;

  before(async () => {
    d = await startTestDaemon({ modules: [createAuthModule()] });
    db = join(d.home, 'vespiary.db');
    await d.services.settings.update('messaging', {
      progress: { level: 'quiet' },
    });
    stored = await storeNewerChat(db);
    d.services.settings.invalidate();
  });

  after(async () => {
    await d.stop();
  });

  /**
   * @param {string[]} args - The command
   * @returns {Promise<CliResult>}
   */
  const run = args =>
    cli(args, { env: { VESPIARY_SOCKET: d.socket }, cwd: d.home });

  it('are left out of an export, whose import then keeps them', async () => {
    const file = join(d.home, 'seed.yaml');
    const exported = await run(['config', 'export', '--json']);
    assert.equal(exported.code, 0, exported.stderr);
    assert.equal(Object.hasOwn(exported.json().settings, 'messaging'), false);
    assert.match(
      exported.stderr,
      /messaging settings left out: they come from a newer Vespiary/
    );

    const written = await run(['config', 'export', '-o', file]);
    assert.equal(written.code, 0, written.stderr);
    const imported = await run(['config', 'import', file, '--force']);
    assert.equal(imported.code, 0, imported.stderr);
    assert.equal(storedChat(db), stored);
  });

  it('do not stop init from adding a channel through a running daemon', async () => {
    const result = await run(init(d.home));
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.json().warnings.join('\n'), /newer Vespiary/);
    assert.equal(storedChat(db), stored);
  });

  it('do not stop init from adding a channel before the daemon starts', async t => {
    const temp = await tempDir('vsp-');
    t.after(() => temp.cleanup());
    const home = join(temp.dir, 'h');
    const options = { env: { HOME: temp.dir }, cwd: temp.dir };
    const first = await cli(init(home), options);
    assert.equal(first.code, 0, first.stderr);
    const path = join(home, 'vespiary.db');
    const newer = await storeNewerChat(path);

    for (const force of [[], ['--force']]) {
      const again = await cli([...init(home), ...force], options);
      assert.equal(again.code, 0, again.stderr);
      assert.match(again.json().warnings.join('\n'), /newer Vespiary/);
      assert.equal(storedChat(path), newer);
    }
  });
});
