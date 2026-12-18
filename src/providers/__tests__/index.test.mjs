import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { startTestDaemon } from '#test/daemon.mjs';

import { accountHome } from '../accounts.mjs';
import { createProvidersModule } from '../index.mjs';

describe('providers module', () => {
  it('serves provider status and refuses impossible role settings', async () => {
    await using daemon = await startTestDaemon({
      modules: [createProvidersModule()],
    });
    await daemon.adminFetch('/api/v1/settings/providers', {
      method: 'PATCH',
      body: { claude: { command: '/nonexistent/claude' } },
    });
    const list = await daemon.adminFetch('/api/v1/providers');
    assert.equal(list.status, 200);
    /** @type {any} */
    const body = await list.json();
    assert.deepEqual(
      body.providers.map((/** @type {any} */ entry) => entry.id),
      [
        'claude',
        'codex',
        'opencode',
        'grok',
        'copilot',
        'perplexity',
        'ollama',
        'mlx',
      ]
    );
    const claude = body.providers[0];
    assert.equal(claude.detected.installed, false);
    assert.equal(claude.capabilities.orchestrator, true);
    assert.equal(body.providers[4].roles.orchestrator === null, false);

    const one = await daemon.adminFetch('/api/v1/providers/codex');
    assert.equal(one.status, 200);
    const missing = await daemon.adminFetch('/api/v1/providers/gemini');
    assert.equal(missing.status, 404);

    const refused = await daemon.adminFetch('/api/v1/settings/orchestrator', {
      method: 'PATCH',
      body: { provider: 'perplexity', model: 'sonar-pro' },
    });
    assert.equal(refused.status, 400);
  });

  it('reports a provider logged in through an account, on this node, once it is tested', async () => {
    await using daemon = await startTestDaemon({
      modules: [createProvidersModule()],
    });
    const codex = join(daemon.home, 'codex');
    await writeFile(
      codex,
      [
        '#!/bin/sh',
        'if [ "$1" = "--version" ]; then echo "codex-cli 0.177.3"; exit 0; fi',
        'if [ "$1 $2" = "login status" ]; then test -f "$CODEX_HOME/auth.json"; exit $?; fi',
        'exit 2',
        '',
      ].join('\n'),
      { mode: 0o755 }
    );
    await daemon.adminFetch('/api/v1/settings/providers', {
      method: 'PATCH',
      body: { codex: { command: codex } },
    });
    const account = await daemon.services.accounts.create({
      provider: 'codex',
      label: 'me',
      authKind: 'cli_login',
    });

    /** @returns {Promise<any>} GET /providers/codex */
    const codexStatus = async () => {
      const response = await daemon.adminFetch('/api/v1/providers/codex');
      assert.equal(response.status, 200);
      return response.json();
    };

    const before = await codexStatus();
    assert.equal(before.detected.installed, true);
    assert.equal(before.detected.authenticated, false);
    assert.equal(before.login.needed, true);
    assert.equal(before.node.id, daemon.daemon.ctx.nodeId);
    assert.equal(before.node.capacity, 3);

    // `codex login` in the account's home, then `accounts test`.
    const home = accountHome(daemon.home, account.id);
    await mkdir(home, { recursive: true });
    await writeFile(join(home, 'auth.json'), '{}');
    const tested = await daemon.adminFetch(
      `/api/v1/accounts/${account.id}/test`,
      { method: 'POST' }
    );
    const outcome = await tested.json();
    assert.deepEqual(outcome, { ok: true, detail: 'logged in' });

    const after = await codexStatus();
    assert.equal(after.detected.authenticated, true);
    assert.deepEqual(after.login.account, { id: account.id, label: 'me' });

    await daemon.services.accounts.update(account.id, { enabled: false });
    const list = await daemon.adminFetch('/api/v1/providers');
    /** @type {any} */
    const body = await list.json();
    assert.equal(body.node.id, daemon.daemon.ctx.nodeId);
    const listed = body.providers.find(
      (/** @type {any} */ entry) => entry.id === 'codex'
    );
    assert.equal(listed.detected.authenticated, false);
  });

  it('does not need a login on a node that runs no jobs, except for its orchestrator', async () => {
    await using daemon = await startTestDaemon({
      modules: [createProvidersModule()],
    });
    await daemon.adminFetch('/api/v1/settings/swarm', {
      method: 'PATCH',
      body: { maxConcurrentJobs: 0 },
    });
    const list = await daemon.adminFetch('/api/v1/providers');
    /** @type {any} */
    const body = await list.json();
    assert.equal(body.node.capacity, 0);
    const needed = Object.fromEntries(
      body.providers.map((/** @type {any} */ entry) => [
        entry.id,
        entry.login.needed,
      ])
    );
    assert.equal(needed.claude, true);
    assert.equal(needed.codex, false);
  });
});
