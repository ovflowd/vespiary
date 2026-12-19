import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createOutputCollector } from '#executor/output-collector.mjs';
import { listProviders } from '#providers/registry.mjs';
import { createTestServices } from '#test/services.mjs';
import { totalTokens } from '#web/lib/format.mjs';

import streams from '../fixtures/usage-streams.json' with { type: 'json' };

for (const provider of listProviders()) {
  it(`${provider.id} job and daily totals match the final stream report`, async t => {
    const test = await createTestServices();
    t.after(() => test.cleanup());
    const collector = createOutputCollector(provider.parseOutputLine);
    const lines = Reflect.get(streams, provider.id) ?? streams.opencode;
    const jobId = 'j_stream';
    for (const event of lines) {
      collector.push(Buffer.from(`${JSON.stringify(event)}\n`));
      const { usage } = collector.result();
      if (usage.length) {
        await test.services.usage.record({
          provider: provider.id,
          jobId,
          role: 'swarm',
          snapshot: { attempt: 'one', entries: usage },
        });
      }
    }
    const job = await test.services.usage.totals({ jobId });
    const [day] = await test.services.usage.summary({ by: 'day' });
    const codex = provider.id === 'codex';
    const expected = codex ? 122433 + 13984 : 100 + 10;
    assert.equal(job.records, 1);
    assert.equal(job.cacheReadTokens, codex ? 5981766 : 40);
    assert.equal(job.cacheWriteTokens, codex ? 0 : 4);
    assert.equal(totalTokens(job), expected);
    assert.ok(day);
    assert.equal(totalTokens(day), expected);
  });
}
