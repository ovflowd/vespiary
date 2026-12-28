import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import Fastify from 'fastify';

import { BODY_LIMIT } from '#api/constants.mjs';
import { createRemoteQueueClient } from '#cluster/remote-queue.mjs';
import { completeBody, failBody } from '#cluster/schemas.mjs';
import { tempDirectory } from '#test/temp.mjs';

import * as reports from '../check-report.mjs';
import { readStatus, signStatus } from '../job-files.mjs';
import { jobStatusSchema } from '../schemas.mjs';

/** @param {number} count - Cases
 * @param {number} failures - Failing prefix
 * @returns {string} JUnit cases */
const cases = (count, failures) =>
  Array.from(
    { length: count },
    (_, i) =>
      `<testcase file="tests/example.test.js" name="test number ${i}" time="0.001">${i < failures ? '<failure message="oops"/>' : ''}</testcase>`
  ).join('');

/** @param {string} body - Cases
 * @param {number} [code] - Exit code
 * @returns {reports.Tests} Full local results */
function parse(body, code = 1) {
  const tests = reports.readTests(
    `<testsuite>${body}</testsuite>`,
    'junit',
    code,
    { cwd: '.', mask: String }
  );
  assert.ok(tests);
  return tests;
}

/** @param {reports.Tests} tests - Full cases
 * @returns {NonNullable<reports.CheckRun['compact']>} Evidence after transport */
function pack(tests) {
  const compact = reports.compactTests(tests);
  assert.ok(compact);
  return structuredClone(compact);
}

const run = {
  command: 'test',
  index: 0,
  code: 1,
  reason: 'exit',
  durationMs: 1,
};

it('compares 20,000 cases including inherited failures and a retry', () => {
  const tests = parse(cases(20001, 2));
  const more = tests.pop();
  assert.ok(more);
  const base = pack(tests);
  const state = (/** @type {reports.Tests} */ items, retry = false) =>
    reports.judgeTests(base, pack(items), retry ? base : undefined, []).state;
  assert.equal(state(tests), 'inherited');
  assert.equal(state(tests.slice(1)), 'blocked');
  assert.equal(state(tests.slice(0, -1).concat(more)), 'blocked');
  tests[0].message = 'f'.repeat(64);
  assert.equal(reports.judgeTests(base, pack(tests)).state, 'blocked');
  assert.equal(state(tests, true), 'blocked');
  assert.equal(
    state([...tests, { ...more, status: 'failed', message: tests[0].message }]),
    'blocked'
  );
  const last = tests.at(-1);
  assert.ok(last);
  last.status = 'skipped';
  assert.equal(state([...tests, more]), 'blocked');
  last.status = 'failed';
  last.message = tests[0].message;
  tests[0].message = tests[1].message;
  assert.equal(state(tests), 'retry');
  assert.equal(state(tests, true), 'flaky');
});

it('fits three 30,000-case reports with 300 failures in status and cluster calls', async () => {
  const compact = pack(parse(cases(30000, 300)));
  const checkRuns = ['target', 'retry', 'flaky'].map(state => ({
    ...run,
    state,
    compact,
  }));
  const resultText = 'x'.repeat(65536);
  const status = {
    checkRuns,
    resultText,
    exitCode: 0,
    signal: null,
    reason: 'exit',
    error: null,
    isError: false,
    sessionId: null,
    usage: [],
    startedAt: 1,
    finishedAt: 2,
  };
  const lease = { jobId: 'job', leaseToken: 'token' };
  const complete = { ...lease, resultText, metadata: { checkRuns } };
  const fail = { ...lease, error: 'failed', checkRuns };
  const key = 'made-up-key';
  const parsed = jobStatusSchema.parse(status);
  const signed = signStatus(parsed, key);
  const text = JSON.stringify(signed);
  await using dir = await tempDirectory('vsp-');
  const path = join(dir.path, 'status.json');
  const paths = /** @type {any} */ ({ job: () => ({ status: path }) });
  const item = /** @type {any} */ ({ id: 'test', state: { statusKey: key } });
  await writeFile(path, text);
  const stored = await readStatus(paths, item);
  assert.equal(stored?.checkRuns?.[2].compact?.failed, 300);
  // A structurally valid edit must still fail wrapper authentication.
  await writeFile(path, text.replace('test number 0', 'test number X'));
  const forged = await readStatus(paths, item);
  assert.equal(forged, null);
  assert.equal(item.forged, true);
  const escaped = signStatus(
    { ...parsed, resultText: '\u0001'.repeat(65536) },
    key
  );
  assert.ok(Buffer.byteLength(JSON.stringify(escaped)) < 1024 * 1024);
  assert.ok(escaped.checkRuns?.every(r => r.oversize && !r.compact));

  assert.ok(completeBody.safeParse(complete).success);
  assert.ok(failBody.safeParse(fail).success);
  for (const body of [text, JSON.stringify(complete), JSON.stringify(fail)]) {
    assert.ok(
      Buffer.byteLength(body) < 1024 * 1024,
      String(Buffer.byteLength(body))
    );
  }
});

it('rejects collisions, incomplete lists and contradictory compact evidence', () => {
  const tests = parse(cases(3, 1));
  const compact = pack(tests);
  const { ran, failures } = compact;
  for (const forged of [
    { ran: ran.slice(8) },
    { ran: ran.slice(0, 8).repeat(3) },
    { ran: '!'.repeat(ran.length) },
    { failures: [] },
    { failures: [...failures, ...failures], failed: 2 },
    { skipped: ran },
    { count: 2 },
    { failures: [['invalid', 'file', 'name']] },
    { failures: [['A'.repeat(86), 'file', 'name']] },
  ]) {
    assert.equal(
      reports.checkRunsSchema.safeParse([
        { ...run, compact: { ...compact, ...forged } },
      ]).success,
      false
    );
  }
  assert.equal(
    reports.checkRunsSchema.safeParse([{ ...run, compact, code: 0 }]).success,
    false
  );
  assert.equal(
    reports.checkRunsSchema.safeParse([{ ...run, compact, tests }]).success,
    false
  );
  const replacement = tests[0].id.slice(0, 12) + 'f'.repeat(52);
  const collision = pack([{ ...tests[0], id: replacement }, ...tests.slice(1)]);
  assert.equal(
    reports.judgeTests(compact, collision, compact, []).state,
    'blocked'
  );
  // Even a forged matching set digest cannot make different failures match.
  collision.all = compact.all;
  assert.equal(reports.judgeTests(compact, collision).state, 'blocked');
  tests[1].id = replacement;
  assert.equal(reports.compactTests(tests), undefined);
});

it('keeps new evidence invisible to legacy readers and compares old arrays safely', () => {
  const tests = parse(cases(2, 1));
  const compact = pack(tests);
  const [current, legacy] = reports.checkRunsSchema.parse([
    { ...run, compact },
    { ...run, tests },
  ]);
  assert.ok(current.compact);
  assert.equal(current.tests, undefined);
  assert.equal(
    reports.judgeTests(legacy.tests, current.compact).state,
    'inherited'
  );
  tests[0].message = 'f'.repeat(64);
  assert.equal(reports.judgeTests(current.compact, tests).state, 'blocked');
});

it('rejects oversized XML and excessive case counts without a prefix', () => {
  const body = cases(1, 1);
  assert.throws(() => parse(body + ' '.repeat(16 * 1024 * 1024)));
  assert.throws(() => parse(cases(50001, 1)));
});

it('fits satellite completions after adding commit metadata and restoring results', async t => {
  const app = Fastify({ bodyLimit: BODY_LIMIT });
  t.after(() => app.close());
  app.post('/api/v1/cluster/complete', request => request.body);
  const client = createRemoteQueueClient({
    primaryUrl: 'https://primary.example',
    token: 'fake',
    fetch: async (url, init) => {
      const response = await app.inject({
        method: 'POST',
        url: new URL(String(url)).pathname,
        headers: { 'content-type': 'application/json' },
        payload: String(init?.body),
      });
      return new Response(response.body, { status: response.statusCode });
    },
  });
  const checkRuns = [50000, 9000].flatMap((count, index) => {
    const compact = pack(parse(cases(count, 0), 0));
    return ['target', 'passed'].map(state => ({
      ...run,
      index,
      state,
      code: 0,
      compact,
    }));
  });
  const result = 'x'.repeat(60000);
  const signed = signStatus(
    jobStatusSchema.parse({
      checkRuns,
      resultText: result,
      exitCode: 0,
      signal: null,
      reason: 'exit',
      error: null,
      isError: false,
      sessionId: null,
      usage: [],
      startedAt: 1,
      finishedAt: 2,
    }),
    'fake-key'
  );
  for (const [bodySize, resultText, dropped] of /** @type {const} */ ([
    [100, result, 0],
    [25000, result, 1],
    [25000, '界'.repeat(60000), 2],
  ])) {
    const message = `fix: example\n\n${'a'.repeat(bodySize)}`;
    const metadata = {
      subjectBody: message,
      issueText: message,
      checkRuns: signed.checkRuns,
    };
    const resultSummary = resultText.slice(0, 500);
    const echoed = await client.complete('job', 'token', {
      resultText,
      resultSummary,
      metadata,
    });
    const sent = completeBody.parse(echoed);
    assert.ok(sent.metadata);
    assert.equal(sent.resultText, resultText);
    assert.equal(sent.resultSummary, resultSummary);
    assert.equal(sent.metadata.subjectBody, message);
    assert.equal(sent.metadata.issueText, message);
    const runs = reports.checkRunsSchema.parse(sent.metadata.checkRuns);
    assert.equal(runs.length, checkRuns.length);
    assert.equal(runs.filter(r => r.oversize).length, dropped);
    assert.equal(runs.filter(r => r.compact).length, runs.length - dropped);
    assert.ok(signed.checkRuns?.every(r => r.compact));
  }
});
