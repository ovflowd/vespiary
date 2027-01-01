import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { expectJson, startTestDaemon } from '#test/daemon.mjs';

import { createClusterModule } from '../index.mjs';

describe('usage a satellite reports', () => {
  it('is bounded, and never stops the reports of usage', async t => {
    const d = await startTestDaemon({ modules: [createClusterModule()] });
    t.after(() => d.stop());
    const { token } = await d.services.tokens.create({
      label: 'sat',
      role: 'node',
    });
    const joined = await d.httpFetch('/api/v1/cluster/join', {
      method: 'POST',
      token,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nodeId: 'n_sats', name: 'sat', version: '0.4.0' }),
    });
    await expectJson(joined, 200);
    const huge = Number.MAX_SAFE_INTEGER;
    const record = {
      provider: 'codex',
      model: 'm1',
      role: 'swarm',
      inputTokens: huge,
      outputTokens: huge,
      cacheReadTokens: huge,
      cacheWriteTokens: huge,
      reasoningTokens: huge,
      costUsd: 1e308,
      fix: { target: 'claude:other', ms: huge },
    };
    const sent = await d.httpFetch('/api/v1/cluster/usage', {
      method: 'POST',
      token,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        records: [
          ...Array.from({ length: 99 }, () => record),
          { ...record, at: huge },
        ],
      }),
    });
    await expectJson(sent, 200);

    for (const path of ['/status', '/usage', '/usage?by=day']) {
      const response = await d.adminFetch(`/api/v1${path}`);
      await expectJson(response, 200);
    }

    const totals = await d.services.usage.totals();
    assert.equal(totals.records, 100);
    assert.equal(totals.inputTokens, 100 * 1e12);
    assert.equal(totals.costUsd, 100 * 1e6);
    const [latest] = await d.services.usage.lastUsed(['codex']);
    assert.ok(Number(latest?.at) <= Date.now());
  });
});
