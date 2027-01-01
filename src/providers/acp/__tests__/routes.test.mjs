import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { cli } from '#src/cli/__tests__/fixtures/cli.mjs';
import { installFakeAdapter, logLines } from '#test/acp.mjs';
import { startTestDaemon } from '#test/daemon.mjs';

import { createProvidersModule } from '../../index.mjs';
import { ADAPTER_PACKAGE, ADAPTER_VERSION } from '../constants.mjs';
import { adapterFolder } from '../install.mjs';

describe('the ACP switch', () => {
  it('is off, and the CLI switches it and says what the node has', async () => {
    await using daemon = await startTestDaemon({
      modules: [createProvidersModule()],
    });
    const env = { VESPIARY_SOCKET: daemon.socket };

    const off = await cli(['providers', 'acp', 'claude', '--json'], { env });
    assert.deepEqual(off.json(), {
      enabled: false,
      version: ADAPTER_VERSION,
      installed: false,
    });

    await installFakeAdapter(daemon.home);
    const on = await cli(['providers', 'acp', 'claude', 'on'], { env });
    assert.equal(on.code, 0, on.stderr);
    assert.match(on.stdout, /ACP adapter for jobs: on/);
    assert.match(on.stdout, /is installed/);

    const back = await cli(['providers', 'acp', 'claude', 'off'], { env });
    assert.match(back.stdout, /ACP adapter for jobs: off/);

    const page = await daemon.daemon.ctx.services.audit.list({ limit: 10 });
    const changes = JSON.stringify(page).match(/provider\.acp/g);
    assert.equal(changes?.length, 2);

    const other = await cli(['providers', 'acp', 'codex', 'on'], { env });
    assert.equal(other.code, 1);
    assert.match(other.stderr, /codex has no ACP adapter/);
  });

  it('installs and removes only when asked, and says what it would do', async () => {
    await using daemon = await startTestDaemon({
      modules: [createProvidersModule()],
    });
    const home = ['--home', daemon.home];

    const printed = await cli(['install', 'acp', 'claude', '--print', ...home]);
    assert.equal(printed.code, 0, printed.stderr);
    assert.match(printed.stdout, /npm ci --omit=optional --ignore-scripts/);
    assert.ok(printed.stdout.includes(`${ADAPTER_PACKAGE}@${ADAPTER_VERSION}`));
    const nothing = await logLines(
      `${adapterFolder(daemon.home)}/package.json`
    );
    assert.deepEqual(nothing, []);

    await installFakeAdapter(daemon.home);
    const removed = await cli([
      'install',
      'acp',
      'claude',
      '--remove',
      ...home,
    ]);
    assert.equal(removed.code, 0, removed.stderr);
    const status = await cli(['providers', 'acp', 'claude', '--json'], {
      env: { VESPIARY_SOCKET: daemon.socket },
    });
    assert.equal(status.json().installed, false);

    const codex = await cli(['install', 'acp', 'codex', ...home]);
    assert.equal(codex.code, 1);
  });
});
