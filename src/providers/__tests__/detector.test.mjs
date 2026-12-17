import assert from 'node:assert/strict';
import {
  chmod,
  mkdir,
  mkdtemp,
  mkdtempDisposable,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { accountHome } from '../accounts.mjs';
import { createDetector } from '../detector.mjs';

/** @import { Account } from '#services/types.d.ts' */

const FAKE_AGENT = new URL(import.meta.resolve('#test/fake-agent.mjs'))
  .pathname;

describe('detector', () => {
  it('caches per provider until the command changes', async () => {
    const detector = createDetector({ ttlMs: 60_000 });
    const providers = { claude: { command: FAKE_AGENT, env: {} } };
    const first = await detector.detect('claude', providers);
    const second = await detector.detect('claude', providers);
    assert.equal(first, second);
    assert.equal(first.installed, true);
    const missing = await detector.detect('claude', {
      claude: { command: '/nonexistent/claude', env: {} },
    });
    assert.equal(missing.installed, false);
    assert.equal(missing.errorCode, 'ENOENT');
  });

  it('tells a CLI that is not executable from a missing one, and looks again when forced', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vespiary-detect-'));
    try {
      const command = join(dir, 'claude');
      await writeFile(command, '#!/bin/sh\necho "1.2.3"\n', { mode: 0o644 });
      const detector = createDetector({ ttlMs: 60_000 });
      const providers = { claude: { command, env: {} } };
      const denied = await detector.detect('claude', providers);
      assert.equal(denied.installed, false);
      assert.equal(denied.errorCode, 'EACCES');
      assert.equal(denied.detail, `${command} is not executable (EACCES)`);

      await chmod(command, 0o755);
      const cached = await detector.detect('claude', providers);
      assert.equal(cached.installed, false);
      const fresh = await detector.detect('claude', providers, { force: true });
      assert.equal(fresh.installed, true);
      assert.equal(fresh.version, '1.2.3');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('counts an enabled login account as logged in, and looks again when accounts change', async () => {
    await using temp = await mkdtempDisposable(join(tmpdir(), 'vsp-detect-'));
    const home = temp.path;
    const command = join(home, 'claude');
    await writeFile(
      command,
      [
        '#!/bin/sh',
        'if [ "$1" = "--version" ]; then echo "2.1.99 (Claude Code)"; exit 0; fi',
        'if [ "$1 $2" = "auth status" ]; then test -f "$CLAUDE_CONFIG_DIR/.credentials.json"; exit $?; fi',
        'exit 2',
        '',
      ].join('\n'),
      { mode: 0o755 }
    );
    const detector = createDetector({
      ttlMs: 60_000,
      env: { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: join(home, 'none') },
    });
    const providers = { claude: { command, env: {} } };
    const login = /** @type {Account} */ ({
      id: 'acc_1',
      provider: 'claude',
      label: 'me',
      authKind: 'cli_login',
      secret: { set: false },
      enabled: true,
    });

    const none = await detector.status('claude', providers, {
      accounts: [],
      home,
    });
    assert.equal(none.detected.authenticated, false);

    await mkdir(accountHome(home, 'acc_1'), { recursive: true });
    await writeFile(
      join(accountHome(home, 'acc_1'), '.credentials.json'),
      '{}'
    );
    const withAccount = await detector.status('claude', providers, {
      accounts: [login],
      home,
    });
    assert.equal(withAccount.detected.authenticated, true);
    assert.equal(withAccount.detected.version, '2.1.99');
    assert.deepEqual(withAccount.login.account, { id: 'acc_1', label: 'me' });
    // The plain detection the executor uses still reports the default home.
    const plain = await detector.detect('claude', providers);
    assert.equal(plain.authenticated, false);

    const disabled = await detector.status('claude', providers, {
      accounts: [{ ...login, enabled: false }],
      home,
    });
    assert.equal(disabled.detected.authenticated, false);

    const cached = await detector.status('claude', providers, {
      accounts: [{ ...login, enabled: false }],
      home,
    });
    assert.equal(cached, disabled);
    detector.invalidate('claude');
    const fresh = await detector.status('claude', providers, {
      accounts: [{ ...login, enabled: false }],
      home,
    });
    assert.notEqual(fresh, disabled);
    detector.invalidate();
  });

  it('lets a forced look reuse a status younger than its refresh floor', async () => {
    let clock = 0;
    const detector = createDetector({ ttlMs: 60_000, now: () => clock });
    const providers = { claude: { command: FAKE_AGENT, env: {} } };
    const opts = { accounts: [], home: tmpdir(), refreshFloorMs: 30_000 };
    const first = await detector.status('claude', providers, opts);

    clock = 29_999;
    const floored = await detector.status('claude', providers, {
      ...opts,
      force: true,
    });
    assert.equal(floored, first);

    clock = 30_000;
    const forced = await detector.status('claude', providers, {
      ...opts,
      force: true,
    });
    assert.notEqual(forced, first);
  });
});
