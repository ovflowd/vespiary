import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { renderMetrics } from '../render.mjs';
import { HOST } from './fixtures/host.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */

/**
 * A module context whose services answer with fixed figures.
 *
 * @returns {ModuleContext} The context
 */
const fakeContext = () =>
  /** @type {ModuleContext} */ (
    /** @type {unknown} */ ({
      nodeId: 'n_1',
      services: {
        health: {
          cache: () => ({
            hits: 3,
            misses: 1,
            skipped: 2,
            unconfirmed: 0,
            entries: 1,
            bytes: 100,
            off: null,
          }),
        },
        jobs: { counts: async () => ({ queued: 2, running: 1 }) },
        nodes: {
          list: async () => [
            {
              id: 'n_1',
              name: 'box',
              role: 'primary',
              lastSeenAt: 5_000,
              draining: false,
            },
          ],
        },
        usage: {
          summary: async () => [
            {
              key: 'claude',
              inputTokens: 10,
              outputTokens: 4,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              reasoningTokens: 1,
              costUsd: 0.5,
            },
          ],
        },
        approvals: { countPending: async () => 3 },
        requests: { countOpen: async () => 0 },
      },
    })
  );

describe('prometheus rendering', () => {
  it('renders cluster, host, process and usage families', async () => {
    const text = await renderMetrics(fakeContext(), {
      host: HOST,
      processes: {
        jobs: [
          {
            id: 'j_1',
            cpuPct: 50,
            rssBytes: 2048,
            diskBytes: null,
            processes: 3,
            source: 'proc',
          },
        ],
        orchestrator: null,
      },
    });
    assert.match(text, /^vespiary_jobs\{state="queued"\} 2$/m);
    assert.match(
      text,
      /^vespiary_node_last_seen_seconds\{node="n_1",name="box",role="primary"\} 5$/m
    );
    assert.match(
      text,
      /^vespiary_node_load\{node="n_1",period="15m"\} 0\.125$/m
    );
    assert.match(
      text,
      /^vespiary_job_cpu_percent\{node="n_1",job="j_1"\} 50$/m
    );
    assert.doesNotMatch(text, /vespiary_job_worktree_bytes/);
    assert.doesNotMatch(text, /vespiary_orchestrator_/);
    assert.match(
      text,
      /^vespiary_usage_tokens_total\{provider="claude",kind="reasoning"\} 1$/m
    );
    assert.match(text, /^vespiary_approvals_pending 3$/m);
    assert.match(
      text,
      /^vespiary_store_cache_reads_total\{node="n_1",result="hit"\} 3$/m
    );
    assert.match(text, /^vespiary_store_cache_off\{node="n_1"\} 0$/m);
  });

  it('leaves the host families out before the first host sample', async () => {
    const text = await renderMetrics(fakeContext(), {
      host: null,
      processes: { jobs: [], orchestrator: null },
    });
    assert.doesNotMatch(text, /vespiary_node_cpu_percent/);
    assert.match(text, /^vespiary_node_running_jobs\{node="n_1"\} 0$/m);
  });
});
