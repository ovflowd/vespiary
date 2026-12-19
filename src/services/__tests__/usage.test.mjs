import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

const DAY = 86_400_000;

for (const driver of DRIVERS) {
  describe(`usage service (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof createTestServices>>} */
    let t;
    beforeEach(async () => {
      t = await createTestServices({ driver });
    });
    afterEach(() => t.cleanup());

    it('records and summarizes by provider, model and UTC day', async () => {
      const day0 = Date.UTC(2026, 5, 1, 23, 0);
      await t.services.usage.record({
        provider: 'codex',
        model: 'm1',
        effort: 'high',
        role: 'swarm',
        inputTokens: 100,
        outputTokens: 10,
        costUsd: 0.5,
        at: day0,
      });
      await t.services.usage.record({
        provider: 'codex',
        model: 'm2',
        role: 'swarm',
        inputTokens: 50,
        at: day0 + 2 * 3_600_000,
      });
      await t.services.usage.record({
        provider: 'claude',
        model: 'm1',
        effort: 'high',
        role: 'orchestrator',
        outputTokens: 7,
        jobId: 'j_1',
        at: day0 + DAY,
      });
      const byEffort = await t.services.usage.summary({ by: 'effort' });
      assert.equal(byEffort.find(row => row.key === 'high')?.costUsd, 0.5);

      const byProvider = await t.services.usage.summary({ by: 'provider' });
      assert.deepEqual(
        byProvider.map(row => [
          row.key,
          row.inputTokens,
          row.outputTokens,
          row.records,
        ]),
        [
          ['claude', 0, 7, 1],
          ['codex', 150, 10, 2],
        ]
      );
      const byDay = await t.services.usage.summary({ by: 'day' });
      assert.deepEqual(
        byDay.map(row => [row.key, row.records]),
        [
          ['2026-06-01', 1],
          ['2026-06-02', 2],
        ]
      );
      const totals = await t.services.usage.totals({ since: day0 + 1 });
      assert.equal(totals.records, 2);
      assert.equal(totals.costUsd, 0);
      const job = await t.services.usage.totals({ jobId: 'j_1' });
      assert.equal(job.outputTokens, 7);
      const byNode = await t.services.usage.summary({ by: 'node' });
      assert.equal(byNode[0]?.key, t.nodeId);
      await assert.rejects(
        t.services.usage.summary({ by: /** @type {any} */ ('color') }),
        { code: 'E_INVALID' }
      );
      await assert.rejects(
        t.services.usage.record({
          provider: 'x',
          role: 'swarm',
          inputTokens: -1,
        }),
        {
          code: 'E_INVALID',
        }
      );
    });

    it('a record replayed with the same key counts once', async () => {
      const record = {
        key: 'j_1:attempt-1:0',
        provider: 'codex',
        role: /** @type {const} */ ('swarm'),
        inputTokens: 9,
      };
      const first = await t.services.usage.record(record);
      const again = await t.services.usage.record(record);
      assert.equal(again, first);
      const totals = await t.services.usage.totals({});
      assert.deepEqual([totals.records, totals.inputTokens], [1, 9]);
      await assert.rejects(
        t.services.usage.record({ ...record, key: 'no spaces' }),
        { code: 'E_INVALID' }
      );
    });
  });
}
