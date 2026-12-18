import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

// The router reads the location when it loads.
globalThis.window = /** @type {any} */ ({
  location: { hash: '#/jobs/j1' },
  addEventListener() {},
  history: { replaceState() {} },
});
const { jobTimeline } = await import('../job-details.mjs');
const { dateTime } = await import('../../../lib/format.mjs');

const MIN = 60_000;

/**
 * A job as GET /jobs/:id returns it, as far as the timeline reads it.
 *
 * @param {Record<string, any>} fields - What differs from a queued job
 * @returns {any} The job
 */
const job = fields => ({
  state: 'queued',
  createdAt: 1000,
  createdBy: 'main',
  startedAt: null,
  finishedAt: null,
  availableAt: null,
  exitCode: null,
  ...fields,
});

describe('job timeline', () => {
  it('has only its creation while the job waits, with its date in view', () => {
    assert.deepEqual(
      jobTimeline(job({})).map(entry => [entry.label, entry.text, entry.note]),
      [['Created', 'By main', dateTime(1000)]]
    );
  });

  it('says how long a running job has run', () => {
    const entries = jobTimeline(
      job({ state: 'running', startedAt: 1000 + MIN }),
      1000 + 4 * MIN
    );
    assert.deepEqual(
      entries.map(entry => [entry.kind, entry.label, entry.note]),
      [
        ['queued', 'Created', dateTime(1000)],
        ['started', 'Started', 'Running for 3m 0s'],
      ]
    );
  });

  it('does not call a resumed job running: it waits with its last start kept', () => {
    const entries = jobTimeline(
      job({ state: 'queued', startedAt: 1000 + MIN }),
      1000 + 4 * MIN
    );
    assert.deepEqual(
      entries.map(entry => [entry.label, entry.note]),
      [
        ['Created', dateTime(1000)],
        ['Started', undefined],
      ]
    );
  });

  it('ends with how the job finished, its run time and exit code', () => {
    const entries = jobTimeline(
      job({
        state: 'failed',
        startedAt: 1000 + MIN,
        finishedAt: 1000 + 3 * MIN,
        exitCode: 1,
      })
    );
    const last = entries.at(-1);
    assert.equal(last?.kind, 'failed');
    assert.equal(last?.label, 'Failed');
    assert.equal(last?.at, 1000 + 3 * MIN);
    assert.equal(last?.note, 'Ran for 2m 0s · exit code 1');
  });

  it('shows when a requeued job is retried, and how its last attempt ended', () => {
    const entries = jobTimeline(
      job({ availableAt: 1000 + 10 * MIN, attempts: 1, exitCode: 2 })
    );
    const last = entries.at(-1);
    assert.equal(last?.kind, 'requeued');
    assert.equal(last?.at, 1000 + 10 * MIN);
    assert.equal(last?.note, 'The last attempt ended with exit code 2');
  });
});
