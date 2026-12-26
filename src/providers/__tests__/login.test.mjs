import assert from 'node:assert/strict';
import { mkdir, mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { accountHome } from '../accounts.mjs';
import { createClaudeAdapter } from '../claude/index.mjs';
import { createCodexAdapter } from '../codex/index.mjs';
import { loginNeeded, resolveLogin } from '../login.mjs';

/** @import { Account } from '#services/types.d.ts' */

/**
 * @param {Partial<Account>} fields
 * @returns {Account}
 */
const account = fields =>
  /** @type {Account} */ ({
    id: 'acc_1',
    provider: 'codex',
    label: 'me',
    authKind: 'cli_login',
    secret: { set: false },
    enabled: true,
    ...fields,
  });

/**
 * Records the environments checked by a successful login probe.
 *
 * @param {Record<string, string>[]} probes - Recorded environments
 * @returns {(env: Record<string, string>) => Promise<{ installed: boolean, authenticated: boolean }>} The probe
 */
const recordLoginProbe = probes => async env => {
  probes.push(env);

  return { installed: true, authenticated: true };
};

describe('resolveLogin', () => {
  const adapter = createCodexAdapter();
  const loggedOut = { installed: true, authenticated: false };

  it('takes the default home when it is logged in, without probing', async () => {
    /** @type {Record<string, string>[]} */
    const probes = [];
    const login = await resolveLogin({
      adapter,
      detected: { installed: true, authenticated: true },
      accounts: [account({})],
      home: '/nonexistent',
      detectWith: recordLoginProbe(probes),
    });
    assert.deepEqual(login, {
      authenticated: true,
      via: 'default',
      account: null,
      checked: 0,
    });
    assert.equal(probes.length, 0);
  });

  it("probes an enabled login account's home on this node", async () => {
    await using temp = await mkdtempDisposable(join(tmpdir(), 'vsp-login-'));
    await mkdir(accountHome(temp.path, 'acc_2'), { recursive: true });
    /** @type {Record<string, string>[]} */
    const probes = [];
    const login = await resolveLogin({
      adapter,
      detected: loggedOut,
      accounts: [
        account({ id: 'acc_0', enabled: false }),
        account({ id: 'acc_1' }),
        account({ id: 'acc_2', label: 'work' }),
        account({ id: 'acc_3', provider: 'claude' }),
      ],
      home: temp.path,
      detectWith: recordLoginProbe(probes),
    });
    assert.deepEqual(login, {
      authenticated: true,
      via: 'account',
      account: { id: 'acc_2', label: 'work' },
      checked: 1,
    });
    // acc_1 has no home here (it logged in on another node), so only acc_2
    // runs the CLI.
    assert.deepEqual(probes, [{ CODEX_HOME: accountHome(temp.path, 'acc_2') }]);
  });

  it('stays logged out when no account home is signed in', async () => {
    await using temp = await mkdtempDisposable(join(tmpdir(), 'vsp-login-'));
    await mkdir(accountHome(temp.path, 'acc_1'), { recursive: true });
    const login = await resolveLogin({
      adapter: createClaudeAdapter(),
      detected: loggedOut,
      accounts: [account({ provider: 'claude' })],
      home: temp.path,
      detectWith: async () => loggedOut,
    });
    assert.deepEqual(login, {
      authenticated: false,
      via: null,
      account: null,
      checked: 1,
    });
  });

  it('counts a stored key or token as usable without running the CLI', async () => {
    const login = await resolveLogin({
      adapter,
      detected: loggedOut,
      accounts: [
        account({ id: 'acc_9', authKind: 'api_key', secret: { set: true } }),
      ],
      home: '/nonexistent',
      detectWith: () => assert.fail('no probe for a stored key'),
    });
    assert.equal(login.authenticated, true);
    assert.deepEqual(login.account, { id: 'acc_9', label: 'me' });
  });

  it('keeps an unknown or uninstalled state as is', async () => {
    const unknown = await resolveLogin({
      adapter,
      detected: { installed: true },
      accounts: [account({})],
      home: '/nonexistent',
      detectWith: () => assert.fail('nothing to probe'),
    });
    assert.equal(unknown.authenticated, undefined);
    const missing = await resolveLogin({
      adapter,
      detected: { installed: false },
      accounts: [account({ authKind: 'api_key', secret: { set: true } })],
      home: '/nonexistent',
      detectWith: () => assert.fail('nothing to probe'),
    });
    assert.equal(missing.authenticated, undefined);
  });
});

describe('loginNeeded', () => {
  it('needs a login on a node that runs jobs or leads with the provider', () => {
    const node = {
      mode: 'standalone',
      orchestrates: false,
      provider: 'claude',
      platform: 'linux',
    };
    assert.equal(loginNeeded({ ...node, capacity: 2 }), true);
    assert.equal(loginNeeded({ ...node, capacity: null }), true);
    assert.equal(loginNeeded({ ...node, capacity: 0 }), false);
    assert.equal(
      loginNeeded({ ...node, capacity: 0, orchestrates: true }),
      true
    );
    // A satellite never runs the orchestrator, whatever the settings say.
    assert.equal(
      loginNeeded({
        ...node,
        mode: 'satellite',
        capacity: 0,
        orchestrates: true,
      }),
      false
    );
  });

  it('needs no login on a Mac for a provider whose jobs it never runs', () => {
    const mac = {
      mode: 'satellite',
      capacity: 2,
      orchestrates: false,
      platform: 'darwin',
    };
    assert.equal(loginNeeded({ ...mac, provider: 'claude' }), false);
    assert.equal(loginNeeded({ ...mac, provider: 'mlx' }), true);
    assert.equal(
      loginNeeded({
        ...mac,
        mode: 'standalone',
        provider: 'claude',
        orchestrates: true,
      }),
      true,
      'a Mac that leads still runs its orchestrator'
    );
  });
});
