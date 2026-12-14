import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { startTestDaemon } from '#test/daemon.mjs';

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
      ['claude', 'codex', 'opencode', 'grok', 'perplexity']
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
});
