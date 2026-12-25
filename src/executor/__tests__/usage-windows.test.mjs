import assert from 'node:assert/strict';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  createExecutorHarness,
  createSourceRepo,
  FAKE_AGENT,
  waitForState,
} from '#test/executor.mjs';
import { reviewedAccount } from '#test/terms.mjs';
import { waitUntil } from '#test/wait.mjs';

describe('executor usage windows', () => {
  it("records the usage windows a job's stream reported for its account", async t => {
    const h = await createExecutorHarness();
    const source = await createSourceRepo();
    h.track(source);
    const resetsAt = Math.floor(h.clock.now() / 1000) + 3600;
    const lines = join(h.paths.home, 'agent-lines.jsonl');
    await writeFile(
      lines,
      [
        {
          type: 'rate_limit_event',
          rate_limit_info: {
            status: 'allowed',
            rateLimitType: 'five_hour',
            utilization: 0.42,
            resetsAt,
          },
        },
        { type: 'result', subtype: 'success', result: 'done' },
      ]
        .map(line => `${JSON.stringify(line)}\n`)
        .join('')
    );
    await h.agentEnv({ FAKE_AGENT_LINES_FILE: lines });
    const executor = h.executor();
    t.after(async () => {
      await executor.stop();
      await h.cleanup();
    });
    const account = await reviewedAccount(h.services, {
      provider: 'claude',
      label: 'main',
      authKind: 'api_key',
      secret: 'sk-ant-test',
    });
    await h.services.projects.create({
      name: 'demo',
      sourceKind: 'path',
      source,
    });
    const job = await h.services.queue.enqueue(
      { project: 'demo', title: 'Look', prompt: 'x', provider: 'claude' },
      { by: 'test' }
    );
    await executor.start();
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    assert.equal(done.state, 'succeeded', done.error ?? '');
    const record = await h.services.usageWindows.get({
      provider: 'claude',
      accountId: account.id,
    });
    assert.deepEqual(
      record?.windows.map(window => [
        window.kind,
        window.usedPercent,
        window.resetsAt,
      ]),
      [['session', 42, resetsAt * 1000]]
    );
  });

  it('records Codex tokens before exit and preserves the session windows', async t => {
    const h = await createExecutorHarness();
    const source = await createSourceRepo();
    h.track(source);
    const codexHome = join(h.paths.home, 'codex-home');
    const resetsAt = Math.floor(h.clock.now() / 1000) + 3600;
    // The shape codex-rs writes: synthetic, not checked against a real CLI.
    const rollout = `${JSON.stringify({
      timestamp: new Date(h.clock.now()).toISOString(),
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: 6104199,
            cached_input_tokens: 5981766,
            output_tokens: 13984,
            reasoning_output_tokens: 2427,
          },
        },
        rate_limits: {
          primary: {
            used_percent: 37.5,
            window_minutes: 300,
            resets_at: resetsAt,
          },
          secondary: {
            used_percent: 12,
            window_minutes: 10_080,
            resets_at: resetsAt + 86_400,
          },
        },
      },
    })}\n`;
    const lines = join(h.paths.home, 'codex-lines.jsonl');
    await writeFile(
      lines,
      `${JSON.stringify({ type: 'thread.started', thread_id: 'fake' })}\n`
    );
    await h.services.settings.update('providers', {
      codex: {
        command: FAKE_AGENT,
        env: {
          CODEX_HOME: codexHome,
          FAKE_AGENT_PAUSE_FILE: lines,
          FAKE_AGENT_LINES_FILE: lines,
          FAKE_AGENT_CODEX_ROLLOUT: rollout,
        },
      },
    });
    const executor = h.executor();
    t.after(async () => {
      await executor.stop();
      await h.cleanup();
    });
    await h.services.projects.create({
      name: 'demo',
      sourceKind: 'path',
      source,
    });
    const job = await h.services.queue.enqueue(
      { project: 'demo', title: 'Look', prompt: 'x', provider: 'codex' },
      { by: 'test' }
    );
    await executor.start();
    await waitUntil(
      async () => {
        const current = await h.services.usage.totals({ jobId: job.id });
        const limits = await h.services.usageWindows.get({
          provider: 'codex',
          accountId: null,
        });
        return current.records > 0 && limits?.windows[0]?.usedPercent === 37.5;
      },
      { what: 'a live Codex snapshot', timeoutMs: 45000 }
    );
    const running = await h.services.jobs.get(job.id);
    assert.equal(running.state, 'running');
    const live = await h.services.usage.totals({ jobId: job.id });
    assert.equal(live.inputTokens, 122433);
    assert.equal(live.outputTokens, 11557);
    assert.equal(live.reasoningTokens, 2427);
    await rm(lines);
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    assert.equal(done.state, 'succeeded', done.error ?? '');
    const final = await h.services.usage.totals({ jobId: job.id });
    assert.deepEqual(final, live);
    const record = await h.services.usageWindows.get({
      provider: 'codex',
      accountId: null,
    });
    assert.deepEqual(
      record?.windows.map(window => [
        window.kind,
        window.usedPercent,
        window.resetsAt,
      ]),
      [
        ['session', 37.5, resetsAt * 1000],
        ['weekly', 12, (resetsAt + 86_400) * 1000],
      ]
    );
  });
});
