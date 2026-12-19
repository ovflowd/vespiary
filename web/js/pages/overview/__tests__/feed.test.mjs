import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { STATUS_EVENTS } from '../../../lib/constants.mjs';
import { matches } from '../../../lib/live.mjs';

/** @import { LiveEvent } from '../../../types.d.ts' */

// The router reads the location when it loads.
globalThis.window = /** @type {any} */ ({
  location: { hash: '#/' },
  addEventListener() {},
  history: { replaceState() {} },
});
const {
  ACTIVITY_LIMIT,
  ACTIVITY_TYPES,
  activityTimeline,
  mergeActivity,
  emptyFeed,
  receiveActivity,
  resumeFeed,
} = await import('../feed.mjs');
const { describeEvent } = await import('../event-lines.mjs');

/**
 * An event of the stream.
 *
 * @param {number} id - Its id
 * @param {string} type - Its type
 * @param {Record<string, any>} [data] - Its data
 * @param {LiveEvent['subject']} [subject] - What it is about
 * @returns {LiveEvent} The event
 */
const event = (id, type, data = {}, subject = null) => ({
  id,
  at: id * 1000,
  type,
  nodeId: 'n1',
  subject,
  data,
});

/**
 * An event about a job.
 *
 * @param {number} id - Its id
 * @param {string} type - Its type, `job.*`
 * @param {string} job - The job's id
 * @param {Record<string, any>} [data] - Its data
 * @returns {LiveEvent} The event
 */
const jobEvent = (id, type, job, data = {}) =>
  event(id, type, { jobId: job, ...data }, { kind: 'job', id: job });

describe('activity feed', () => {
  it('leaves orchestrator state changes out, so they cannot push job events away', () => {
    assert.ok(!ACTIVITY_TYPES.includes('orchestrator.state'));
    const jobs = [1, 2, 3].map(id =>
      jobEvent(id, 'job.started', `j${id}`, { title: `Job ${id}` })
    );
    const flips = Array.from({ length: 50 }, (_, index) =>
      event(10 + index, 'orchestrator.state', {
        state: index % 2 ? 'idle' : 'working',
      })
    );
    const merged = mergeActivity(jobs, flips);
    assert.deepEqual(
      activityTimeline(merged).map(entry => entry.text),
      ['Job 3', 'Job 2', 'Job 1']
    );
  });

  it('the orchestrator card still refreshes on state changes', () => {
    assert.ok(
      STATUS_EVENTS.some(pattern => matches('orchestrator.state', pattern))
    );
  });

  it('keeps the newest events, each once', () => {
    const recent = Array.from({ length: ACTIVITY_LIMIT }, (_, index) =>
      event(index + 1, 'job.queued', { title: `Job ${index + 1}` })
    );
    const live = [
      event(ACTIVITY_LIMIT, 'job.queued'),
      event(99, 'alert', { text: 'Disk low' }),
    ];
    const merged = mergeActivity(recent, live);
    assert.equal(merged.length, ACTIVITY_LIMIT + 1);
    assert.equal(describeEvent(merged[0] ?? event(0, 'x')).text, 'Disk low');
    assert.equal(new Set(merged.map(item => item.id)).size, ACTIVITY_LIMIT + 1);
  });

  it('says how an approval ended and who decided it, in plain words', () => {
    const lines = [
      event(1, 'approval.requested', {
        ref: 'P4MX',
        summary: 'Write back to `web-prod:site`\n2 to add or change',
      }),
      event(2, 'approval.decided', {
        ref: 'K7QF',
        state: 'approved',
        by: 'passkey:Demo laptop',
      }),
      event(3, 'approval.decided', {
        ref: 'K7QF',
        state: 'cancelled',
        by: 'cli',
      }),
      event(4, 'approval.expired', { ref: 'B9KE' }),
    ].map(item => describeEvent(item));
    assert.deepEqual(
      lines.map(line => [line.label, line.text ?? line.name, line.note]),
      [
        ['Approval requested', 'P4MX: Write back to web-prod:site', undefined],
        ['Approval approved', 'K7QF', 'Approved by Demo laptop'],
        ['Approval withdrawn', 'K7QF', 'Withdrawn by the CLI'],
        ['Approval expired', 'B9KE', 'Expired: nobody decided in time'],
      ]
    );
  });
});

describe('activity timeline', () => {
  it("folds a job's consecutive events into one entry with its progression", () => {
    const events = [
      jobEvent(3, 'job.succeeded', 'j3', { title: 'smoke test job-3' }),
      jobEvent(2, 'job.started', 'j3', { title: 'smoke test job-3' }),
      jobEvent(1, 'job.queued', 'j3', { title: 'smoke test job-3' }),
    ];
    const [entry, ...rest] = activityTimeline(events);
    assert.deepEqual(rest, []);
    assert.ok(entry);
    assert.equal(entry.label, 'Job');
    assert.equal(entry.text, 'smoke test job-3');
    assert.equal(entry.kind, 'finished');
    assert.equal(entry.at, 3000, 'the time of the latest event');
    assert.deepEqual(
      entry.steps?.map(step => [step.label, step.at]),
      [
        ['queued', 1000],
        ['started', 2000],
        ['finished', 3000],
      ]
    );
  });

  it('folds only consecutive events: another job in between starts a new entry', () => {
    const events = [
      jobEvent(3, 'job.started', 'j1', { title: 'One' }),
      jobEvent(2, 'job.queued', 'j2', { title: 'Two' }),
      jobEvent(1, 'job.queued', 'j1', { title: 'One' }),
    ];
    const entries = activityTimeline(events);
    assert.deepEqual(
      entries.map(entry => [entry.label, entry.text]),
      [
        ['Job started', 'One'],
        ['Job queued', 'Two'],
        ['Job queued', 'One'],
      ]
    );
  });

  it('gives an entry another key when an event joins it, so it arrives again', () => {
    const queued = jobEvent(1, 'job.queued', 'j1', { title: 'One' });
    const started = jobEvent(2, 'job.started', 'j1', { title: 'One' });
    const [before] = activityTimeline([queued]);
    const [after] = activityTimeline([started, queued], new Set([2]));
    assert.notEqual(before?.key, after?.key);
    assert.equal(after?.fresh, true);
  });

  it('names a job by its title from any of its events, its id otherwise', () => {
    const [titled] = activityTimeline([
      jobEvent(2, 'job.cancelled', 'j1', { by: 'passkey:Demo laptop' }),
      jobEvent(1, 'job.queued', 'j1', { title: 'Translate the docs' }),
    ]);
    assert.equal(titled?.text, 'Translate the docs');
    assert.equal(titled?.note, 'Cancelled by Demo laptop');
    const [bare] = activityTimeline([jobEvent(1, 'job.cancelled', 'j9')]);
    assert.equal(bare?.text, 'j9');
    assert.equal(bare?.note, undefined);
  });

  it('names who cancelled a job as the approvals do, not by its raw actor id', () => {
    const notes = ['cli', 'passkey:Demo laptop', 'vespiary'].map(
      by => describeEvent(jobEvent(1, 'job.cancelled', 'j1', { by })).note
    );
    assert.deepEqual(notes, [
      'Cancelled by the CLI',
      'Cancelled by Demo laptop',
      'Cancelled by Vespiary',
    ]);
  });

  it('says why a job is back in the queue: a retry, a usage limit or a human', () => {
    const notes = [
      { reason: 'retry', availableAt: 9000 },
      { reason: 'usage_limit', availableAt: 9000 },
      { reason: 'resume', by: 'passkey:Demo laptop' },
      { reason: 'retry', by: 'cli' },
    ].map(data => describeEvent(jobEvent(1, 'job.requeued', 'j1', data)).note);
    assert.deepEqual(notes, [
      'Retries after a failed attempt',
      'Waits for its usage limit to reset',
      'Resumed by Demo laptop',
      'Retried by the CLI',
    ]);
  });

  it('folds a held job that a human resumed, saying who resumed it', () => {
    const [entry] = activityTimeline([
      jobEvent(2, 'job.requeued', 'j1', {
        reason: 'resume',
        by: 'passkey:Demo laptop',
      }),
      jobEvent(1, 'job.parked', 'j1', { title: 'One', reason: 'held' }),
    ]);
    assert.deepEqual(
      entry?.steps?.map(step => [step.label, step.note]),
      [
        ['held', undefined],
        ['requeued', 'Resumed by Demo laptop'],
      ]
    );
    assert.equal(entry?.note, 'Resumed by Demo laptop');
  });

  it('folds a failed attempt, its retry and the final failure into one entry', () => {
    const events = [
      jobEvent(5, 'job.failed', 'j4', { error: 'xcodebuild exited with 65' }),
      jobEvent(4, 'job.started', 'j4'),
      jobEvent(3, 'job.requeued', 'j4', { reason: 'retry', availableAt: 3500 }),
      jobEvent(2, 'job.started', 'j4'),
      jobEvent(1, 'job.queued', 'j4', { title: 'Update the iOS target' }),
    ];
    const [entry, ...rest] = activityTimeline(events);
    assert.deepEqual(rest, []);
    assert.equal(entry?.kind, 'failed');
    assert.equal(entry?.text, 'Update the iOS target');
    assert.equal(entry?.note, 'xcodebuild exited with 65');
    assert.equal(entry?.at, 5000);
    assert.deepEqual(
      entry?.steps?.map(step => [step.label, step.note]),
      [
        ['queued', undefined],
        ['started', undefined],
        ['requeued', 'Retries after a failed attempt'],
        ['started', undefined],
        ['failed', 'xcodebuild exited with 65'],
      ]
    );
  });

  it('says why a job failed and when a parked job was only held', () => {
    const [failed] = activityTimeline([
      jobEvent(1, 'job.failed', 'j1', { title: 'One', error: 'exit 1' }),
    ]);
    assert.equal(failed?.label, 'Job failed');
    assert.equal(failed?.note, 'exit 1');
    const [held] = activityTimeline([
      jobEvent(1, 'job.parked', 'j1', { title: 'One', reason: 'held' }),
    ]);
    assert.equal(held?.label, 'Job held');
  });

  it('links each entry to its job, request, approval, node or orchestrator', () => {
    const entries = activityTimeline([
      jobEvent(7, 'job.queued', 'j_1', { title: 'One' }),
      event(
        6,
        'request.posted',
        { title: 'Make invoices retry-safe', from: 'Alex' },
        { kind: 'request', id: 'rq_1' }
      ),
      event(
        5,
        'approval.requested',
        { ref: 'K7QF', summary: 'Deploy acme-web' },
        { kind: 'approval', id: 'ap_1' }
      ),
      event(
        4,
        'approval.decided',
        {
          ref: 'H8WC',
          state: 'denied',
          by: 'Robin',
          via: 'discord:300000000000000001',
        },
        { kind: 'approval', id: 'ap_2' }
      ),
      event(
        3,
        'alert',
        { kind: 'node.stale', text: 'Node node-3 stopped heartbeating' },
        { kind: 'node', id: 'n_3' }
      ),
      event(
        2,
        'alert',
        {
          kind: 'orchestrator.usage_limited',
          text: 'The orchestrator is paused',
          orchestratorId: 'east',
        },
        { kind: 'orchestrator', id: 'n_1' }
      ),
      event(1, 'alert', { kind: 'disk', text: 'Disk low' }),
      event(0, 'alert', {
        kind: 'orchestrator.usage_restored',
        text: 'The orchestrator is working again',
      }),
    ]);
    assert.deepEqual(
      entries.map(entry => [entry.kind, entry.label, entry.href]),
      [
        ['queued', 'Job queued', '#/jobs/j_1'],
        ['request', 'Request opened', '#/requests/rq_1'],
        ['approval-requested', 'Approval requested', '#/approvals?ref=K7QF'],
        ['approval-denied', 'Approval denied', '#/approvals?ref=H8WC'],
        ['node-down', 'Node down', '#/nodes'],
        ['paused', 'Orchestrator paused', '#/orchestrator/east'],
        ['other', 'Alert', undefined],
        ['resumed', 'Orchestrator resumed', '#/orchestrator'],
      ]
    );
    assert.equal(entries[1]?.note, 'From Alex');
    assert.equal(entries[2]?.text, 'K7QF: Deploy acme-web');
    assert.equal(entries[3]?.note, 'Denied by Robin via Discord');
  });

  it("folds an approval's request and decision", () => {
    const subject = { kind: 'approval', id: 'ap_1' };
    const [entry] = activityTimeline([
      event(2, 'approval.decided', { ref: 'K7QF', state: 'approved' }, subject),
      event(
        1,
        'approval.requested',
        { ref: 'K7QF', summary: 'Deploy' },
        subject
      ),
    ]);
    assert.equal(entry?.label, 'Approval');
    assert.equal(entry?.text, 'K7QF: Deploy');
    assert.equal(entry?.kind, 'approval-approved');
    assert.deepEqual(
      entry?.steps?.map(step => step.label),
      ['requested', 'approved']
    );
  });

  it('animates in only entries whose latest event arrived live', () => {
    const entries = activityTimeline(
      [
        jobEvent(4, 'job.queued', 'j3', { title: 'Three' }),
        jobEvent(3, 'job.started', 'j2', { title: 'Two' }),
        jobEvent(2, 'job.queued', 'j2', { title: 'Two' }),
        jobEvent(1, 'job.queued', 'j1', { title: 'One' }),
      ],
      new Set([4, 3])
    );
    assert.deepEqual(
      entries.map(entry => entry.fresh),
      [true, true, false]
    );
  });
});

describe('security advisory alerts', () => {
  it('names them and links them to the Updates page, not their node', () => {
    const node = { kind: 'node', id: 'n_1' };
    const lines = [
      describeEvent(
        event(1, 'alert', { kind: 'updates.security', text: 'x' }, node)
      ),
      describeEvent(
        event(2, 'alert', { kind: 'updates.security.resolved' }, node)
      ),
    ];

    assert.deepEqual(
      lines.map(line => [line.kind, line.label, line.href]),
      [
        ['security', 'Security advisories', '#/updates'],
        ['security-resolved', 'Advisories resolved', '#/updates'],
      ]
    );
  });
});

describe('activity window', () => {
  const events = Array.from({ length: 100 }, (_, i) =>
    jobEvent(100 - i, 'job.started', String(i))
  );
  const full = { ...emptyFeed, events };

  it('resumes history just before the oldest retained event', () => {
    const feed = receiveActivity(full, event(101, 'alert'), false);
    assert.equal(feed.events.length, 100);
    assert.equal(feed.events[0]?.id, 101);
    assert.equal(feed.next, '2');
    assert.equal(feed.count, 0);
  });

  it('keeps the reading anchor and counts only new arrivals until returning to the top', () => {
    let feed = full;
    for (let id = 101; id <= 205; id++) {
      feed = receiveActivity(feed, event(id, 'alert'), true);
    }
    feed = receiveActivity(feed, event(205, 'alert'), true);
    assert.equal(feed.events, events);
    assert.equal(feed.count, 105);
    assert.equal(feed.pending.length, 100);
    const latest = resumeFeed(feed);
    assert.equal(latest.count, 0);
    assert.equal(latest.pending.length, 0);
    assert.equal(latest.events[0]?.id, 205);
    assert.equal(latest.next, '106');
  });

  it('groups six distinct jobs of one kind in a minute across unrelated events', () => {
    const jobs = events.slice(0, 6);
    assert.equal(activityTimeline(jobs.slice(1)).length, 5);
    const entries = activityTimeline([
      event(102, 'alert'),
      ...jobs.slice(0, 3),
      jobEvent(98, 'job.failed', 'other'),
      ...jobs.slice(3),
      jobEvent(1, 'job.started', 'older'),
    ]);
    assert.deepEqual(
      entries.slice(1).map(entry => entry.label),
      ['6 jobs started', 'Job failed', 'Job started']
    );
  });
});
