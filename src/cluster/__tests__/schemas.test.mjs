import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { grantBody, releaseBody } from '#git/routes.mjs';
import { syncBody } from '#updates/schemas.mjs';

import {
  completeBody,
  failBody,
  joinBody,
  leaseBody,
  leaseRefBody,
  nodeBody,
  runningBody,
  samplesBody,
  usageBody,
} from '../schemas.mjs';

/** @import { ZodType } from 'zod' */

const lease = { jobId: 'j_1', leaseToken: 'token-1' };

// A rolling upgrade runs the primary ahead of its satellites
// (docs/deployment/bare-metal.md#several-nodes): a field an older satellite
// sends must keep its name, and every field added since 0.1.0 must stay
// optional.

/** @type {[string, ZodType, unknown][]} */
const FROM_0_1 = [
  [
    'join',
    joinBody,
    {
      nodeId: 'n_abcd1234',
      name: 'gpu-box',
      labels: ['gpu'],
      capacity: 2,
      version: '0.1.0',
    },
  ],
  ['node', nodeBody, { stats: { cpu: 0.5 } }],
  [
    'lease',
    leaseBody,
    { requestId: 'request-1', capacity: 2, labels: ['gpu'], projects: ['web'] },
  ],
  ['heartbeat', leaseRefBody, lease],
  ['running', runningBody, { ...lease, pid: 42, branch: 'vespiary/j_1' }],
  [
    'complete',
    completeBody,
    {
      ...lease,
      exitCode: 0,
      resultSummary: 'done',
      resultText: 'done',
      metadata: {},
    },
  ],
  ['fail', failBody, { ...lease, error: 'boom', retryable: true, exitCode: 1 }],
  ['usage', usageBody, { records: [{ provider: 'claude', role: 'swarm' }] }],
  [
    'samples',
    samplesBody,
    { records: [{ subjectKind: 'node', subjectId: 'n_abcd1234' }] },
  ],
];

const UPDATE_ITEM = {
  id: 'vespiary',
  kind: 'vespiary',
  label: 'Vespiary',
  installed: '0.2.0',
  latest: '0.3.0',
  source: 'github',
  state: 'outdated',
  install: 'package',
  path: '/usr/local/bin/vespiary',
  applicable: true,
  command: null,
  note: null,
  restartPending: false,
};

const UPDATE_RESULT = {
  requestId: 'u_1',
  target: 'agent:claude',
  ok: false,
  from: '2.1.0',
  to: null,
  at: 1,
  error: 'npm failed',
  note: 'retry later',
};

/** @type {[string, ZodType, unknown][]} */
const FROM_0_2 = [
  [
    'join',
    joinBody,
    {
      nodeId: 'n_abcd1234',
      name: 'gpu-box',
      labels: ['gpu'],
      capacity: 2,
      version: '0.2.0',
      platform: 'linux',
      capabilities: ['agents', 'runners', 'files'],
    },
  ],
  [
    'lease',
    leaseBody,
    {
      requestId: 'request-1',
      capacity: 2,
      gpuCapacity: 1,
      labels: ['gpu'],
      projects: ['web'],
      providerLimits: { ollama: 1, mlx: 0 },
    },
  ],
  [
    'fail',
    failBody,
    {
      ...lease,
      error: 'usage limit',
      retryable: true,
      exitCode: 1,
      usageLimited: { availableAt: 1 },
    },
  ],
  [
    'usage',
    usageBody,
    {
      records: [
        {
          key: 'j_1:1',
          jobId: 'j_1',
          nodeId: 'n_abcd1234',
          provider: 'claude',
          accountId: 'ac_1',
          model: 'opus',
          role: 'swarm',
          inputTokens: 1,
          outputTokens: 2,
          cacheReadTokens: 3,
          cacheWriteTokens: 4,
          reasoningTokens: 5,
          costUsd: 0.5,
          at: 1,
        },
      ],
    },
  ],
  [
    'samples',
    samplesBody,
    {
      records: [
        {
          subjectKind: 'job',
          subjectId: 'j_1',
          nodeId: 'n_abcd1234',
          at: 1,
          cpuPct: 50,
          rssBytes: 1024,
          diskBytes: 2048,
          data: { pids: 3 },
        },
      ],
    },
  ],
  [
    'updates',
    syncBody,
    {
      report: {
        nodeId: 'n_abcd1234',
        checkedAt: 1,
        latestCheckedAt: 1,
        items: [UPDATE_ITEM],
        last: UPDATE_RESULT,
      },
      request: { id: 'u_2', state: 'running', detail: 'installing' },
    },
  ],
  ['git grant', grantBody, { ...lease, purpose: 'push' }],
  ['git release', releaseBody, lease],
];

describe('cluster schemas', () => {
  it('takes a per-provider limit of 0 from a node that cannot run it', () => {
    const body = leaseBody.parse({ providerLimits: { ollama: 1, mlx: 0 } });
    assert.deepEqual(body.providerLimits, { ollama: 1, mlx: 0 });
    assert.equal(
      leaseBody.safeParse({ providerLimits: { mlx: -1 } }).success,
      false
    );
  });

  it('takes every body a 0.1.0 satellite sends, with the fewest fields', () => {
    for (const [call, schema, body] of FROM_0_1) {
      const result = schema.safeParse(body);
      assert.ok(result.success, `${call}: ${result.error?.message}`);
    }
  });

  it('takes the fields and calls a 0.2.0 satellite added since 0.1.0', () => {
    for (const [call, schema, body] of FROM_0_2) {
      const result = schema.safeParse(body);
      assert.ok(result.success, `${call}: ${result.error?.message}`);
    }
  });

  it('takes what ended a job, and drops a kind only a newer satellite knows', () => {
    const body = { jobId: 'j_1', leaseToken: 'lease', error: 'gone' };
    const known = failBody.parse({ ...body, kind: 'process' });
    assert.equal(known.kind, 'process');
    const later = failBody.parse({ ...body, kind: 'from-later' });
    assert.equal(later.kind, undefined);
  });

  it('refuses a field it does not know, so an older primary refuses a newer satellite', () => {
    assert.equal(leaseBody.safeParse({ fromLater: 1 }).success, false);
    assert.equal(nodeBody.safeParse({ fromLater: 1 }).success, false);
  });
});
