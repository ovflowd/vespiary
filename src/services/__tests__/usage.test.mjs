import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { DAY_MS } from '#core/constants.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

/** @import { SqlValue } from '#store/types.d.ts' */

for (const driver of DRIVERS) {
  describe(`usage service (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof createTestServices>>} */
    let t;
    beforeEach(async () => {
      t = await createTestServices({ driver });
    });
    afterEach(() => t.cleanup());

    it('counts first fixes once, including author fallback spend within project scope', async () => {
      const { usage, queue } = t.services;
      const project = await createProject(t.services);
      const job = await queue.enqueue(
        { project: project.id, title: 'fix', prompt: 'edit' },
        { by: 'test' }
      );
      const target = 'claude:other';
      for (const passed of [true, false, false]) {
        await usage.record({
          jobId: job.id,
          role: 'swarm',
          provider: 'codex',
          snapshot: {
            attempt: String(passed),
            entries: [
              { costUsd: 9 },
              {
                model: 'other',
                costUsd: 1,
                inputTokens: 10,
                fix: {
                  target,
                  passed,
                  ms: 23,
                  provider: 'claude',
                  accountId: null,
                },
              },
              ...(passed
                ? []
                : [
                    {
                      model: 'author',
                      costUsd: 2,
                      inputTokens: 4,
                      fix: { target, ms: 11 },
                    },
                  ]),
            ],
          },
        });
      }
      const rows = await usage.summary({ by: 'fix', projectIds: [project.id] });
      assert.equal(rows.length, 1);
      assert.equal(rows[0].attempts, 2);
      assert.equal(rows[0].passed, 1);
      assert.equal(rows[0].durationMs, 57);
      assert.equal(rows[0].inputTokens, 24);
      assert.equal(rows[0].costUsd, 4);
      const hidden = await usage.summary({ by: 'fix', projectIds: [] });
      assert.deepEqual(hidden, []);
    });

    for (const reassigned of [false, true]) {
      it(`locks legacy satellite usage through insertion (reassigned ${reassigned})`, async ctx => {
        const { store, services } = t;
        const project = await createProject(services);
        const job = await services.queue.enqueue(
          { project: project.id, title: 'work', prompt: 'work' },
          { by: 'test' }
        );
        await services.queue.lease({ nodeId: 'original' });
        if (reassigned) {
          await store.run("UPDATE jobs SET lease_node='other' WHERE id=?", [
            job.id,
          ]);
        }
        const get = store.get.bind(store);
        const run = store.run.bind(store);
        /** @type {string[]} */
        const operations = [];
        ctx.mock.method(
          store,
          'get',
          async (
            /** @type {string} */ sql,
            /** @type {SqlValue[]} */ params
          ) => {
            if (sql.includes('FROM jobs')) {
              assert.ok(store.inTx());
              if (driver === 'postgres') {
                assert.match(sql, /FOR UPDATE/i);
              }
              operations.push('lease');
            }
            return get(sql, params);
          }
        );
        ctx.mock.method(
          store,
          'run',
          async (
            /** @type {string} */ sql,
            /** @type {SqlValue[]} */ params
          ) => {
            if (sql.includes('INSERT INTO usage')) {
              assert.ok(store.inTx());
              operations.push('usage');
            }
            return run(sql, params);
          }
        );
        const write = services.usage.recordFromSatellite(
          { provider: 'codex', role: 'swarm', jobId: job.id, inputTokens: 7 },
          'original'
        );
        if (reassigned) {
          await assert.rejects(write, { code: 'E_CONFLICT' });
        } else {
          await write;
        }
        assert.deepEqual(
          operations,
          reassigned ? ['lease'] : ['lease', 'usage']
        );
      });
    }

    for (const change of ['reassigned', 'completed']) {
      it(`rejects satellite usage after the job is ${change}`, async () => {
        const { queue, usage } = t.services;
        const project = await createProject(t.services);
        await queue.enqueue(
          { project: project.id, title: 'Work', prompt: 'Build' },
          { by: 'test' }
        );
        const job = await queue.lease({ nodeId: 'first' });
        assert.ok(job);
        if (change === 'reassigned') {
          await t.store.run("UPDATE jobs SET lease_node='second' WHERE id=?", [
            job.id,
          ]);
        } else {
          await queue.complete(job.id, job.leaseToken);
        }
        await assert.rejects(
          usage.recordFromSatellite(
            { jobId: job.id, provider: 'codex', role: 'swarm', inputTokens: 7 },
            'first'
          ),
          /not leased by this node/
        );
        const rows = await usage.summary({ by: 'node' });
        assert.deepEqual(rows, []);
      });
    }

    it('records and summarizes by provider, model and UTC day', async () => {
      const day0 = Date.UTC(2026, 5, 1, 23, 0);
      t.clock.set(Date.UTC(2026, 5, 3));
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
        at: day0 + DAY_MS,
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

    it('still sums rows that are larger than any report may be', async () => {
      const project = await createProject(t.services);
      const job = await t.services.queue.enqueue(
        { project: project.id, title: 'fix', prompt: 'edit' },
        { by: 'test' }
      );
      const base = {
        provider: 'codex',
        model: 'm1',
        role: /** @type {const} */ ('swarm'),
      };
      for (let index = 0; index < 100; index++) {
        await t.services.usage.record({
          ...base,
          jobId: job.id,
          key: `old${index}`,
          fix: { target: 'claude:other', ms: 1 },
          at: 2,
        });
      }
      // As stored before reports were bounded.
      const huge = Number.MAX_SAFE_INTEGER;
      await t.store.run(
        `UPDATE usage SET input_tokens = ?, output_tokens = ?,
           cache_read_tokens = ?, cache_write_tokens = ?, reasoning_tokens = ?,
           cost_usd = ?, fix_ms = ?
         WHERE at = 2`,
        [huge, huge, huge, huge, huge, 1e308, huge]
      );
      await t.services.usage.record({ ...base, key: 'undated' });
      await t.store.run("UPDATE usage SET at = ? WHERE id LIKE '%undated'", [
        huge,
      ]);

      const totals = await t.services.usage.totals();
      assert.equal(totals.records, 101);
      assert.ok(totals.inputTokens > 9e17);
      assert.equal(totals.costUsd, 100 * 1e6);
      const byDay = await t.services.usage.summary({ by: 'day' });
      assert.deepEqual(
        byDay.map(row => row.key),
        ['1970-01-01']
      );
      const fixes = await t.services.usage.summary({ by: 'fix' });
      assert.equal(fixes[0]?.records, 100);
      const used = await t.services.usage.lastUsed(['codex']);
      assert.equal(used[0]?.at, 2);
      const recent = await t.services.usage.totals({ since: 1 });
      assert.equal(recent.records, 100);
      const byProvider = await t.services.usage.summary({ since: 1 });
      assert.equal(byProvider[0]?.records, 100);
    });

    it('replaces interim model rows while preserving other attempts', async () => {
      const base = {
        provider: 'codex',
        jobId: 'j_1',
        role: /** @type {const} */ ('swarm'),
      };
      await t.services.usage.record({
        ...base,
        snapshot: { attempt: 'previous', entries: [{ inputTokens: 10 }] },
      });
      await t.services.usage.record({
        ...base,
        snapshot: {
          attempt: 'current',
          entries: [
            { model: 'a', inputTokens: 20 },
            { model: 'b', inputTokens: 30 },
          ],
        },
      });
      const final = {
        ...base,
        snapshot: {
          attempt: 'current',
          entries: [{ model: 'c', inputTokens: 45 }],
        },
      };
      await t.services.usage.record(final);
      await t.services.usage.record(final);
      const totals = await t.services.usage.totals();
      assert.equal(totals.records, 2);
      assert.equal(totals.inputTokens, 55);
    });

    it('keeps API charges separate from subscription estimates, including mixed days', async () => {
      const base = {
        provider: 'claude',
        role: /** @type {const} */ ('swarm'),
        model: 'claude-sonnet-4-6',
      };
      const login = await t.services.accounts.create({
        provider: 'claude',
        label: 'Max',
        authKind: 'cli_login',
      });
      const key = await t.services.accounts.create({
        provider: 'claude',
        label: 'API',
        authKind: 'api_key',
        secret: 'test',
      });
      await t.services.usage.record({
        ...base,
        accountId: login.id,
        inputTokens: 1000,
        outputTokens: 1000,
        reasoningTokens: 250,
        cacheReadTokens: 1000,
        cacheWriteTokens: 1000,
        costUsd: 0.19,
      });
      await t.services.usage.record({
        ...base,
        accountId: key.id,
        costUsd: 0.03,
      });
      await t.services.usage.record({ ...base, accountId: key.id });
      const totals = await t.services.usage.totals();
      assert.equal(totals.costUsd, 0.03);
      assert.equal(totals.subscriptionRecords, 1);
      assert.equal(totals.reportedRecords, 1);
      assert.equal(totals.estimatedCostUsd, 0.02205);
      await t.services.usage.record({
        ...base,
        model: 'unknown',
        inputTokens: 10,
      });
      const mixed = await t.services.usage.totals();
      assert.equal(mixed.estimatedCostUsd, null);
      assert.equal(mixed.subscriptionRecords, 2);
    });

    it('names the model each account last ran without a chosen one', async () => {
      const project = await createProject(t.services);
      const { queue, usage } = t.services;
      /** @param {string | null} chosen @param {string} model @param {string | null} accountId */
      const run = async (chosen, model, accountId) => {
        t.clock.advance(1000);
        await queue.enqueue(
          {
            project: project.id,
            title: 'work',
            prompt: 'work',
            provider: 'claude',
            ...(chosen && { model: chosen }),
          },
          { by: 'test' }
        );
        const job = await queue.lease({ nodeId: 'node' });
        assert.ok(job);
        await queue.complete(job.id, job.leaseToken, {
          metadata: { model, accountId },
        });
      };
      await run(null, 'claude-opus-5-5', 'ac_work');
      await run(null, 'claude-sonnet-5-6', null);
      await run(null, 'claude-opus-5-6', 'ac_work');
      await run('claude-haiku-5-5', 'claude-haiku-5-5', 'ac_work');
      const jobs = await usage.defaultRuns('claude');
      assert.deepEqual(
        jobs.map(({ accountId, model }) => [accountId, model]),
        [
          ['ac_work', 'claude-opus-5-6'],
          [null, 'claude-sonnet-5-6'],
        ]
      );

      // An orchestrator's session on the same accounts is a run too.
      t.clock.advance(1000);
      const work = { provider: 'claude', accountId: 'ac_work', model: null };
      await usage.noteDefaultRun(work, [
        { model: 'claude-haiku-5-5', outputTokens: 5 },
        { model: 'claude-fable-5-2', outputTokens: 90 },
      ]);
      const sonnet = { model: 'claude-sonnet-5', outputTokens: 9 };
      await usage.noteDefaultRun({ ...work, model: 'sonnet' }, [sonnet]);
      // An error the CLI writes itself has no output of a model.
      await usage.noteDefaultRun(work, [{ model: 'none', outputTokens: 0 }]);
      const [newest, other, ...rest] = await usage.defaultRuns('claude');
      assert.equal(newest?.model, 'claude-fable-5-2');
      assert.equal(other?.accountId, null);
      assert.deepEqual(rest, []);
      const codex = await usage.defaultRuns('codex');
      assert.deepEqual(codex, []);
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
