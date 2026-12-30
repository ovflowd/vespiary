import assert from 'node:assert/strict';
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { KeyMask } from '#core/key-mask.mjs';
import { createPaths } from '#core/paths.mjs';
import { codexUsageReader } from '#providers/codex/live-usage.mjs';
import { getProvider } from '#providers/registry.mjs';

import { ACCOUNT_DIR } from '../constants.mjs';
import { stageReviewAccount } from '../review-account.mjs';
import { launchSpecSchema } from '../schemas.mjs';
import { describeExit, collectJobOutput } from '../wrapper-usage.mjs';

for (const staged of [true, false]) {
  const scenario = staged ? 'a staged review account' : 'a rollout over 5 MiB';
  it(`recovers cancelled Codex usage from ${scenario} before the first tick`, async () => {
    await using home = await mkdtempDisposable(join(tmpdir(), 'wrapper-'));
    const files = createPaths(home.path).job('j_test');
    await mkdir(files.scratch, { recursive: true });
    const adapter = getProvider('codex');
    const spec = launchSpecSchema.parse({
      version: 1,
      jobId: 'j_test',
      attempt: 'first',
      provider: 'codex',
      parser: 'codex',
      command: 'codex',
      model: null,
      args: [],
      cwd: files.scratch,
      review: { root: home.path, commit: 'a'.repeat(40), account: staged },
      stdin: 'ignore',
      timeoutMs: 30000,
    });
    const run = {
      files,
      spec,
      adapter,
      parseOutputLine: adapter.parseOutputLine,
      mode: 0o600,
      mask: new KeyMask(),
      env: { CODEX_HOME: join(files.dir, ACCOUNT_DIR) },
      pidInfo: { pid: 1, startTime: null },
    };
    const { output } = await collectJobOutput(run, async (child, collector) => {
      if (staged) {
        const level = await stageReviewAccount(child);
        await level(true);
      }
      collector.push(
        Buffer.from('{"type":"thread.started","thread_id":"thread"}\n')
      );
      const day = join(child.env.CODEX_HOME, 'sessions', '2026', '12', '17');
      await mkdir(day, { recursive: true });
      const path = join(day, 'rollout-2026-12-17T10-00-00-thread.jsonl');
      const tool = JSON.stringify({
        type: 'response_item',
        payload: { output: 'x'.repeat(1024) },
      });
      const padding = staged ? '' : `${tool}\n`.repeat(5120);
      const event = JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { total_token_usage: { input_tokens: 25, output_tokens: 0 } },
        },
      });
      // A trailing event without its newline may still be in progress.
      const unfinished = event.replace('25', '99');
      await writeFile(path, `${padding}${event}\n${unfinished}`);
      if (!staged) {
        const live = await codexUsageReader(child.env)('thread');
        assert.equal(live, null);
      }
      return {
        reason: 'cancelled',
        exit: { code: null, signal: 'SIGTERM', spawnError: null },
        setupError: null,
      };
    });
    assert.equal(output.usage[0]?.inputTokens, 25);
  });
}

it('charges only the fallback increment from a cumulative author session', () => {
  const target = 'codex:other';
  const run = /** @type {any} */ ({
    spec: { gate: { firstFix: { target } } },
    adapter: { sessionUsage: true },
    beforeFallback: [{ model: 'author', inputTokens: 10, costUsd: 1 }],
    fixUsage: [
      {
        model: 'other',
        inputTokens: 3,
        costUsd: 0.1,
        fix: { target, passed: false, ms: 12 },
      },
    ],
    fallbackMs: 20,
  });
  const result = describeExit(
    run,
    /** @type {any} */ ({
      exit: { code: 0 },
      setupError: null,
      reason: 'exit',
    }),
    /** @type {any} */ ({
      usage: [{ model: 'author', inputTokens: 15, costUsd: 1.5 }],
    })
  );
  assert.deepEqual(
    result.usage.map(row => [row.inputTokens, row.costUsd, row.fix?.ms]),
    [
      [10, 1, undefined],
      [3, 0.1, 12],
      [5, 0.5, 20],
    ]
  );
});

for (const [scenario, extra] of /** @type {[string, any][]} */ ([
  ['a fix session of this wrapper', { fixUsage: [{ model: 'other' }] }],
  ['a fix session before a restart', { spec: { firstFix: { spent: true } } }],
  ['no fix session', { spec: { firstFix: { spent: false } } }],
])) {
  it(`names the writers of the work only without another model: ${scenario}`, () => {
    const { spec, fixUsage } = extra;
    const run = /** @type {any} */ ({
      spec: { model: 'author', gate: spec },
      fixUsage,
    });
    const { reportedModel, reportedModels } = describeExit(
      run,
      /** @type {any} */ ({
        exit: { code: 0 },
        setupError: null,
        reason: 'exit',
      }),
      /** @type {any} */ ({ usage: [{ model: 'author', outputTokens: 1 }] })
    );
    const known = scenario === 'no fix session';
    assert.equal(reportedModel, known ? 'author' : null);
    assert.deepEqual(reportedModels, known ? ['author'] : undefined);
  });
}
