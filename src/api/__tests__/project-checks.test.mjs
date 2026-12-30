/** @import { TestDaemon } from '#test/types.d.ts' */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { startTestDaemon } from '#test/daemon.mjs';
import { routeModules } from '#test/route-modules.mjs';
import { createProject } from '#test/services.mjs';

/** @param {number} count
 * @returns {string} */
const ids = count =>
  Array.from({ length: count }, (_, n) => `j_${n}`).join(',');

describe('the checks of a project over HTTP', () => {
  /** @type {TestDaemon} */
  let d;
  /** @type {Record<string,string>} */
  const jobs = {};
  /** @type {string} */
  let token;

  before(async () => {
    d = await startTestDaemon({ modules: routeModules() });
    ({ token } = await d.services.tokens.create({
      label: 'reads',
      role: 'observer',
    }));
    for (const name of ['alpha', 'bravo']) {
      await createProject(d.services, name);
      const job = await d.services.queue.enqueue(
        { project: name, title: name, prompt: 'x' },
        { by: 'person:a' }
      );
      jobs[name] = job.id;
      const lease = await d.services.queue.lease({ nodeId: 'node' });
      assert.equal(lease?.id, job.id);
      await d.services.projects.update(name, {
        providerOverrides: { mergeQueue: { checks: [['npm', 'test']] } },
      });
      await d.services.queue.fail(job.id, String(lease?.leaseToken), {
        error: 'red',
        retryable: false,
        checkRuns: [
          {
            index: 0,
            command: '["npm","test"]',
            durationMs: 1000,
            code: 1,
            reason: 'exit',
          },
        ],
      });
    }
  });
  after(() => d.stop());

  /** @param {string} query
   * @returns {Promise<{status:number,body:any}>} */
  const read = async query => {
    const response = await d.httpFetch(
      `/api/v1/projects/alpha/checks${query}`,
      { headers: { authorization: `Bearer ${token}` } }
    );
    const body = await response.json();
    return { status: response.status, body };
  };

  it('gives the whole list, or what explains the failures of some jobs', async () => {
    const whole = await read('');
    assert.equal(whole.status, 200);
    assert.deepEqual(Object.keys(whole.body), ['checks']);
    assert.equal(whole.body.checks[0].stopped, 1);

    const own = await read(`?failed=${jobs.alpha}`);
    assert.equal(own.status, 200);
    const [{ check, ...failure }, ...others] = own.body.failures;
    assert.deepEqual(others, []);
    assert.equal(check, whole.body.checks[0].id);
    assert.deepEqual(failure, { jobId: jobs.alpha, tests: null });
    // Nothing is known about the check yet.
    assert.deepEqual(own.body.checks, []);
  });

  it('says nothing about jobs of another project, not even that they exist', async () => {
    const none = { status: 200, body: { checks: [], failures: [] } };
    for (const id of [jobs.bravo, 'j_nobody']) {
      const other = await read(`?failed=${id}`);
      assert.deepEqual(other, none, id);
    }
    const both = await read(`?failed=${jobs.bravo},${jobs.alpha}`);
    assert.deepEqual(
      both.body.failures.map((/** @type {any} */ one) => one.jobId),
      [jobs.alpha]
    );
  });

  it('takes 200 ids and refuses more, none and one that is too long', async () => {
    const most = await read(`?failed=${ids(200)}`);
    assert.equal(most.status, 200);
    for (const query of [ids(201), '', ',', 'x'.repeat(101)]) {
      const refused = await read(`?failed=${query}`);
      assert.equal(refused.status, 400, query.slice(0, 20));
    }
  });
});
