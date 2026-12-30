import assert from 'node:assert/strict';
import { it } from 'node:test';

import {
  completeBody,
  failBody,
  leaseBody,
  runningBody,
  usageBody,
} from '../schemas.mjs';

/** @import { ZodType } from 'zod' */

const lease = { jobId: 'j_test', leaseToken: 'original-lease' };
const attempt = '79d500de-c3cf-4777-a50b-f37e99c98643';
const tokens = { model: 'gpt-5.5', inputTokens: 5, outputTokens: 8 };
/** @type {Record<string, [ZodType, unknown]>} */
const cases = {
  offer: [leaseBody, { memory: { free: 500, ceiling: 1000, auto: true } }],
  start: [runningBody, { ...lease, attempt }],
  completion: [
    completeBody,
    { ...lease, attempt, memory: { peak: 700, oom: false } },
  ],
  failure: [
    failBody,
    {
      ...lease,
      attempt,
      error: 'Memory limit',
      memory: { peak: 900, oom: true },
    },
  ],
  usage: [
    usageBody,
    {
      records: [
        {
          ...tokens,
          jobId: lease.jobId,
          provider: 'codex',
          role: 'swarm',
          snapshot: {
            attempt,
            final: true,
            leaseToken: lease.leaseToken,
            entries: [tokens],
          },
        },
      ],
    },
  ],
};

/** @type {Record<string, [ZodType, unknown]>} */
const developmentBuild = {
  offer: [leaseBody, { capacity: 2, ruleProof: true }],
  completion: [
    completeBody,
    {
      ...lease,
      shadow: { paths: ['a.mjs'], rules: [], guards: [] },
      metadata: { proofResult: { state: 'passed' } },
    },
  ],
  failure: [
    failBody,
    { ...lease, error: 'Tests failed', shadow: { reason: 'full' } },
  ],
};

for (const [message, [schema, data]] of Object.entries(developmentBuild)) {
  it(`takes the ${message} of a development build of 0.3.0, which knew check rules`, () => {
    assert.ok(schema.safeParse(data).success);
  });
}

for (const [message, [schema, data]] of Object.entries(cases)) {
  it(`accepts an in-flight ${message} from an upgraded satellite`, () => {
    const parsed = schema.parse(data);
    assert.partialDeepStrictEqual(parsed, data);
  });
}
