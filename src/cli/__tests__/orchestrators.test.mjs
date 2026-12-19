import assert from 'node:assert/strict';
import { it } from 'node:test';

import {
  createFakeProvider,
  createFakeTmux,
} from '#orchestrator/__tests__/fixtures/fakes.mjs';
import { createOrchestratorModule } from '#orchestrator/index.mjs';
import { startTestDaemon } from '#test/daemon.mjs';

import { cli } from './fixtures/cli.mjs';

for (const main of [true, false]) {
  const command = main
    ? ['orchestrator', 'use']
    : ['orchestrators', 'set', 'second'];
  it(`${command.join(' ')} clears an inherited pin only when switching providers`, async t => {
    const d = await startTestDaemon({
      modules: [
        createOrchestratorModule({
          createTmux: () => createFakeTmux(),
          getProvider: id => ({ ...createFakeProvider(), id }),
          tickMs: 0,
          sleep: async () => {},
        }),
      ],
    });
    t.after(() => d.stop());
    const account = await d.services.accounts.create({
      provider: 'claude',
      label: 'pinned',
      authKind: 'api_key',
      secret: 'sk-test',
    });
    /** @param {string[]} args */
    const run = async args => {
      const result = await cli(args, { env: { VESPIARY_SOCKET: d.socket } });
      assert.equal(result.code, 0, result.stderr);
      const section = await d.services.settings.get('orchestrator');
      return main ? section.account : section.instances[0]?.account;
    };
    if (!main) {
      await run(['orchestrators', 'add', 'second', 'claude']);
    }
    await run([...command, 'claude', '--account', account.id]);
    const same = await run([...command, 'claude:opus']);
    assert.equal(same, account.id);
    const changed = await run([...command, 'codex']);
    assert.equal(changed, null);
    await run(
      main
        ? ['orchestrator', 'restart']
        : ['orchestrators', 'restart', 'second']
    );
    const pinned = await run([...command, 'claude', '--account', account.id]);
    assert.equal(pinned, account.id);
  });
}
