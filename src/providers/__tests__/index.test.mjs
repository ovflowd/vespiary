import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { nodeAvailability } from '#executor/leasing.mjs';
import { createRuntime } from '#executor/runtime.mjs';
import { identityOf } from '#orchestrator/instances.mjs';
import { SessionSetup } from '#orchestrator/setup.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { reviewedAccount } from '#test/terms.mjs';

import { accountHome } from '../accounts.mjs';
import { detectorOf } from '../detector.mjs';
import { createProvidersModule } from '../index.mjs';
import { getProvider } from '../registry.mjs';

describe('providers module', () => {
  it('finds missing sign-in tools and installs Copilot with the node installer', async () => {
    const env = { PATH: '', HOME: '', TMPDIR: process.env.TMPDIR };
    await using daemon = await startTestDaemon({
      modules: [createProvidersModule({ env })],
    });
    env.HOME = daemon.home;
    env.PATH = `${join(daemon.home, '.local', 'bin')}:${daemon.home}`;
    await mkdir(join(daemon.home, '.local', 'bin'), {
      recursive: true,
      mode: 0o755,
    });
    await writeFile(
      join(daemon.home, 'npm'),
      `#!/bin/sh
if [ "$1" = prefix ]; then echo "$HOME"; exit; fi
case "$*" in *'@github/copilot@'*) ;; *) exit 2 ;; esac
printf '#!/bin/sh\\necho 1.0.0\\n' > "$HOME/.local/bin/copilot"
/bin/chmod +x "$HOME/.local/bin/copilot"
`,
      { mode: 0o755 }
    );
    const response = await daemon.adminFetch('/api/v1/login-tools');
    const before = await response.json();
    assert.equal(before.tools.length, 7);
    assert.ok(before.tools.every((/** @type {any} */ tool) => !tool.installed));
    const copilot = before.tools.find(
      (/** @type {any} */ tool) => tool.id === 'copilot'
    );
    assert.match(copilot.message, /GitHub Copilot isn't installed on /);
    assert.equal(copilot.command, 'vespiary install agents copilot');
    const invalid = await daemon.adminFetch('/api/v1/login-tools/other', {
      method: 'POST',
    });
    assert.equal(invalid.status, 400);
    const installed = await daemon.adminFetch('/api/v1/login-tools/copilot', {
      method: 'POST',
    });
    const after = await installed.json();
    assert.equal(installed.status, 200, JSON.stringify(after));
    assert.deepEqual(
      after.tools.filter((/** @type {any} */ tool) => tool.installed),
      [{ ...copilot, canInstall: false, installed: true, message: null }]
    );
  });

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

  it('reports a provider logged in through an account, on this node and to its executor, once it is tested', async () => {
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
    const account = await reviewedAccount(daemon.services, {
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
    const runtime = createRuntime(daemon.daemon.ctx, {}, { release() {} });
    const held = await nodeAvailability(runtime);
    assert.equal(held.codex, 'is signed out');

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
    const free = await nodeAvailability(runtime);
    assert.equal(free.codex, undefined);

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

  it('shares one detector between the dashboard, the executor and the orchestrators', async () => {
    await using daemon = await startTestDaemon({
      modules: [createProvidersModule()],
    });
    const { ctx } = daemon.daemon;
    const shared = detectorOf(ctx);
    assert.ok(shared);
    const runtime = createRuntime(ctx, {}, { release() {} });
    assert.equal(runtime.detector, shared);
    const setup = new SessionSetup({
      ctx,
      getProvider,
      apiUrl: daemon.url,
      env: {},
      identity: identityOf('main', ctx.paths),
      settingsOf: () => ctx.services.settings.get('orchestrator'),
    });
    assert.equal(setup.detector, shared);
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
