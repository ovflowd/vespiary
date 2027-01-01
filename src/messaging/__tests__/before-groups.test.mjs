import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createProject } from '#test/services.mjs';

import { createHarness, PHONES } from './fixtures/harness.mjs';

/** @import { Harness } from './fixtures/harness.mjs' */

/** @type {Harness} */
let h;
/** @type {{ open: string, closed: string, job: string }[]} */
let work;

/**
 * Everything one person hears back for the same messages, with ids replaced.
 *
 * @param {any} person - Their roles and own permissions
 * @returns {Promise<string[]>} One line per message: what came back, if
 * anything
 */
const conversation = async person => {
  await h.services.people.update('Carol', person);
  const lines = [];

  for (const [index, { open, closed, job }] of work.entries()) {
    for (const text of [
      `yes ${closed}`,
      `/approve ${closed}`,
      `/job ${job}`,
      `/park ${job}`,
      `/prio ${job} top`,
      `/cancel ${job.slice(0, 12)}`,
      `no ${open}`,
    ]) {
      const before = h.sent().length;
      await h.receive({ from: PHONES.carol, chatKind: 'dm', text });
      const heard = h
        .sent()
        .slice(before)
        .map(item => ('text' in item ? item.text : item.type))
        .join(' | ')
        // Every message has a header since 0.1.2.
        .replace(/^\S+ \*(?:Reply|Approval update)\*\n+/, '')
        .replaceAll(/_\d\d:\d\d.*?_/g, '')
        .replaceAll(new RegExp([open, closed].join('|'), 'g'), 'REF')
        .replaceAll(/`[a-z0-9_]{6,}`|\bj_[a-z0-9]+/g, 'JOB')
        .split('\n')[0];
      lines.push(`${index} ${text.split(' ')[0]}: ${heard}`);
    }
  }

  return lines;
};

describe('a private chat of people from before groups', () => {
  beforeEach(async () => {
    h = await createHarness({
      messaging: { approvals: { inDm: true, reactions: false } },
    });
    work = [];

    for (const name of ['site', 'api']) {
      await createProject(h.services, name);
      const job = await h.services.queue.enqueue(
        { project: name, title: `Fix ${name}`, prompt: 'p' },
        { by: 'test' }
      );
      const ask = () =>
        h.services.approvals.create({
          kind: 'command',
          summary: `Deploy ${name}`,
          requestedBy: 'orchestrator',
          jobId: job.id,
        });
      const open = await ask();
      const closed = await ask();
      await h.services.approvals.decide(closed.ref, {
        approve: true,
        by: 'cli',
        via: 'socket',
        roles: ['owner'],
      });
      work.push({ open: open.ref, closed: closed.ref, job: job.id });
    }
  });
  afterEach(() => h.stop());

  // What c754bf834, before groups, answered to the same messages. How a denial
  // is worded changed in 0.1.2.
  for (const [name, person, before] of /** @type {const} */ ([
    [
      'member',
      { roles: ['member'], permissions: null },
      [
        '0 yes: ',
        '0 /approve: ',
        '0 /job: *Job* JOB `Fix site`',
        '0 /park: `/park` needs the queue permission.',
        '0 /prio: `/prio` needs the queue permission.',
        '0 /cancel: `/cancel` needs the queue permission.',
        '0 no: You may not answer approvals.',
        '1 yes: ',
        '1 /approve: ',
        '1 /job: *Job* JOB `Fix api`',
        '1 /park: `/park` needs the queue permission.',
        '1 /prio: `/prio` needs the queue permission.',
        '1 /cancel: `/cancel` needs the queue permission.',
        '1 no: You may not answer approvals.',
      ],
    ],
    [
      'limited to ask',
      { permissions: { actions: ['ask'], projects: ['site'] } },
      [
        '0 yes: There is no pending approval `REF`.',
        '0 /approve: There is no pending approval `REF`.',
        '0 /job: *Job* JOB `Fix site`',
        '0 /park: `/park` needs the queue permission.',
        '0 /prio: `/prio` needs the queue permission.',
        '0 /cancel: `/cancel` needs the queue permission.',
        '0 no: There is no pending approval `REF`.',
        '1 yes: There is no pending approval `REF`.',
        '1 /approve: There is no pending approval `REF`.',
        '1 /job: No job JOB.',
        '1 /park: `/park` needs the queue permission.',
        '1 /prio: `/prio` needs the queue permission.',
        '1 /cancel: `/cancel` needs the queue permission.',
        '1 no: There is no pending approval `REF`.',
      ],
    ],
    [
      'limited to approve',
      { permissions: { actions: ['approve'], projects: ['site'] } },
      [
        '0 yes: Ref `REF` is not open any more (approved).',
        '0 /approve: Ref `REF` is not open any more (approved).',
        '0 /job: `/job` needs the ask permission.',
        '0 /park: `/park` needs the queue permission.',
        '0 /prio: `/prio` needs the queue permission.',
        '0 /cancel: `/cancel` needs the queue permission.',
        '0 no: Carol denied ref `REF`.',
        '1 yes: There is no pending approval `REF`.',
        '1 /approve: There is no pending approval `REF`.',
        '1 /job: `/job` needs the ask permission.',
        '1 /park: `/park` needs the queue permission.',
        '1 /prio: `/prio` needs the queue permission.',
        '1 /cancel: `/cancel` needs the queue permission.',
        '1 no: There is no pending approval `REF`.',
      ],
    ],
    [
      'limited to ask and queue',
      { permissions: { actions: ['ask', 'queue'], projects: ['site'] } },
      [
        '0 yes: There is no pending approval `REF`.',
        '0 /approve: There is no pending approval `REF`.',
        '0 /job: *Job* JOB `Fix site`',
        '0 /park: Parked JOB.',
        '0 /prio: Could not do that: only queued jobs can be moved (job JOB is parked)',
        '0 /cancel: Cancelled JOB `Fix site`.',
        '0 no: There is no pending approval `REF`.',
        '1 yes: There is no pending approval `REF`.',
        '1 /approve: There is no pending approval `REF`.',
        '1 /job: No job JOB.',
        '1 /park: No job JOB.',
        '1 /prio: No job JOB.',
        '1 /cancel: No job JOB.',
        '1 no: There is no pending approval `REF`.',
      ],
    ],
  ])) {
    it(`says the same as ever to somebody ${name}`, async () => {
      const heard = await conversation(person);
      assert.deepEqual(heard, before);
    });
  }
});
