import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { createProject } from '#test/services.mjs';

import { deliverInbox } from '../notification-delivery.mjs';
import { enqueueInternal, enqueueNotification } from '../outbox.mjs';
import { createHarness, PHONES } from './fixtures/harness.mjs';

/** @import { Harness } from './fixtures/harness.mjs' */

const THUMBS_UP = '\u{1F44D}';
const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082',
  'hex'
);

/** @type {Harness} */
let h;
/** @type {string} */
let ops;
/** @type {string} */
let mia;

/**
 * Asks for an approval of a new job and delivers its notice.
 *
 * @param {string} project - The job's project
 * @returns {Promise<{ jobId: string, id: string, ref: string }>} The job and
 * the approval
 */
const pending = async project => {
  const job = await h.services.queue.enqueue(
    { project, title: `Fix ${project}`, prompt: 'p' },
    { by: 'test' }
  );
  const { id, ref } = await h.services.approvals.create({
    kind: 'command',
    summary: `Deploy ${project}`,
    requestedBy: 'orchestrator',
    jobId: job.id,
  });
  await h.settle();

  return { jobId: job.id, id, ref };
};

/**
 * What Mia was sent in private.
 *
 * @returns {{ messageId: string, text: string }[]} The messages
 */
const dms = () =>
  h
    .sent()
    .flatMap(item =>
      item.type === 'dm' && item.to === PHONES.carol
        ? [{ messageId: item.messageId, text: item.text }]
        : []
    );

/**
 * Sends a private message as Mia.
 *
 * @param {string} text - The message
 * @returns {Promise<string>} The last thing she was sent then
 */
const say = async text => {
  await h.receive({ from: PHONES.carol, chatKind: 'dm', text });

  return dms().at(-1)?.text ?? '';
};

describe('somebody who reads everywhere and works in one project', () => {
  beforeEach(async () => {
    h = await createHarness({
      messaging: {
        approvals: { inDm: true, reactions: true },
        web: { enabled: true },
      },
    });
    const { groups, people } = h.services;
    await createProject(h.services, 'site');
    await createProject(h.services, 'api');
    const made = await groups.create({
      name: 'Ops',
      permissions: ['approve', 'queue'],
    });
    ops = made.id;
    const carol = await people.get('Carol');
    mia = carol.id;
    await people.update(mia, {
      name: 'Mia',
      groups: [
        { group: 'read', projects: null },
        { group: ops, projects: ['site'] },
      ],
    });
  });
  afterEach(() => h.stop());

  it('hears of the approvals she may decide, and decides them by reaction', async () => {
    const site = await pending('site');
    const api = await pending('api');
    const texts = dms().map(({ text }) => text);
    assert.ok(texts.some(text => text.includes(site.ref)));
    assert.ok(!texts.some(text => text.includes(api.ref)));

    // The owner's copy of the other notice, as if she reacted to that one.
    const copy = h
      .sent()
      .find(item => item.type === 'dm' && item.text.includes(api.ref));
    const mine = dms().find(({ text }) => text.includes(site.ref));
    assert.ok(copy?.type === 'dm' && mine);

    for (const { messageId } of [copy, mine]) {
      await h.react({ from: PHONES.carol, messageId, emoji: THUMBS_UP });
    }

    const decided = await h.services.approvals.get(site.id);
    assert.equal(decided.state, 'approved');
    const other = await h.services.approvals.get(api.id);
    assert.equal(other.state, 'pending');
  });

  it('answers in chat for her project, and is told where she may not', async () => {
    const site = await pending('site');
    const api = await pending('api');
    const refused = await say(`yes ${api.ref}`);
    assert.match(refused, /Not decided: Mia may not decide approvals for api/);
    await say(`yes ${site.ref}`);
    const decided = await h.services.approvals.get(site.id);
    assert.equal(decided.state, 'approved');
    const parked = await say(`/park ${site.jobId}`);
    assert.match(parked, /Parked/);
    const kept = await say(`/park ${api.jobId}`);
    assert.match(kept, /You may not change jobs of api/);
    const listed = await say('/queue');
    assert.match(listed, /Fix api/);
    await say(`/resume ${site.jobId}`);
    const moved = await say(`/prio ${site.jobId} top`);
    assert.match(moved, /Moved .* top/);
    const job = await h.services.jobs.get(api.jobId);
    assert.equal(job.state, 'queued');
  });

  it('lets whoever operates a project change its jobs in chat', async () => {
    const { people, queue } = h.services;
    await people.update(mia, {
      groups: [
        { group: 'read', projects: null },
        { group: 'sre', projects: ['site'] },
      ],
    });
    const [site, api] = await Promise.all(
      ['site', 'api'].map(project =>
        queue.enqueue({ project, title: 'Work', prompt: 'p' }, { by: 'test' })
      )
    );

    const parked = await say(`/park ${site.id}`);
    assert.match(parked, /Parked/);
    const kept = await say(`/cancel ${api.id}`);
    assert.match(kept, /may not change jobs of api/);
  });

  it('looks around in chat without the group Read', async () => {
    const { groups, people } = h.services;
    const site = await pending('site');
    const api = await pending('api');
    const only = [{ group: ops, projects: ['site'] }];
    await people.update(mia, { groups: only });
    const queued = await say('/queue');
    assert.match(queued, /Fix site/);
    assert.doesNotMatch(queued, /Fix api/);
    // Nothing ticked is for whoever may only look.
    await groups.update(ops, { permissions: [] });

    for (const [command, answer] of /** @type {const} */ ([
      ['/help', /`\/status`(?:.|\n)*`\/job <id>`/],
      ['/status', /1 queued/],
      ['/jobs', /Recently finished/],
      [`/job ${site.jobId}`, /Fix site/],
      [`/job ${api.jobId}`, /No job/],
      [`/park ${site.jobId}`, /needs the queue permission/],
    ])) {
      const heard = await say(command);
      assert.match(heard, answer, command);
    }
  });

  it('gets no digest prepared for other groups than hers', async () => {
    const { kv, people } = h.services;
    await pending('site');
    await pending('api');
    await kv.set('notification-delivery', `person:${mia}`, {
      action: 'delivery',
      kinds: ['approval'],
      channels: ['web'],
      start: 0,
      end: 0,
    });
    const deps = {
      services: h.services,
      clock: h.clock,
      hub: h.hub,
      log: createLogger({ level: 'silent' }),
    };
    /**
     * What she was sent in digests.
     *
     * @returns {Promise<string[] | undefined>} The keys of the items
     */
    const sent = () => kv.get('notification-sent', `person:${mia}:web`);
    const { withNotificationLock } = h.services;
    await deliverInbox({
      ...deps,
      services: {
        ...h.services,
        // Added up, her rights stay the same: only the project moves.
        withNotificationLock: async (...args) => {
          await people.update(mia, {
            groups: [
              { group: 'read', projects: null },
              { group: ops, projects: ['api'] },
            ],
          });

          return withNotificationLock(...args);
        },
      },
    });
    const stale = await sent();
    assert.equal(stale, undefined);
    await deliverInbox(deps);
    const current = await sent();
    assert.equal(current?.length, 1);
  });

  it('hears of failed jobs in the projects where she may do something about them', async () => {
    const { projects } = h.services;

    for (const name of ['site', 'api']) {
      const project = await projects.get(name);
      await enqueueInternal(
        h.services,
        {
          kind: 'alert',
          text: `Build of ${name} failed`,
          to: ['Mia'],
          projectId: project.id,
          requiredPermission: 'notifications.receive:alert',
        },
        h.clock.now()
      );
    }

    await h.settle();
    const texts = dms().map(({ text }) => text);
    assert.deepEqual(
      ['site', 'api'].map(name =>
        texts.some(text => text.includes(`Build of ${name}`))
      ),
      [true, false]
    );
  });

  it('is meant by role:approver while a group lets her approve', async () => {
    const { groups } = h.services;
    const call = (/** @type {string} */ text) =>
      enqueueNotification(
        h.services,
        { to: ['role:approver'], text, dm: true },
        { now: h.clock.now() }
      );
    await call('First call');
    await h.settle();
    assert.ok(dms().some(({ text }) => text.includes('First call')));
    await call('Second call');
    await groups.update(ops, { permissions: ['queue'] });
    await h.settle();
    assert.ok(!dms().some(({ text }) => text.includes('Second call')));
  });

  it('may send files, as whoever approves somewhere', async () => {
    const { groups, requests } = h.services;
    const send = async () => {
      await h.receive({
        from: PHONES.carol,
        chatKind: 'dm',
        text: 'Look at this',
        files: [{ kind: 'image', mime: 'image/png', data: PNG }],
      });
      const open = await requests.listOpen();

      return open.map(({ text }) => text).join('\n');
    };
    const taken = await send();
    assert.match(taken, /attachment saved at/);
    await groups.update(ops, { permissions: ['queue'] });
    const refused = await send();
    assert.match(refused, /attachment from Mia discarded/);
  });

  it('gets no answer once she is in no group', async () => {
    await h.services.people.update(mia, { groups: [] });
    const before = h.sent().length;

    for (const text of ['/help', '/status', 'Hello?']) {
      await h.receive({ from: PHONES.carol, chatKind: 'dm', text });
    }

    await h.settle();
    assert.equal(h.sent().length, before);
    const open = await h.services.requests.listOpen();
    assert.deepEqual(open, []);
  });

  it('reads old answers only where the permission they needed still counts', async () => {
    const { projects, webChat } = h.services;
    const site = await projects.get('site');
    const api = await projects.get('api');

    for (const requiredPermission of /** @type {const} */ ([
      'job.view',
      'job.approve',
      'queue',
    ])) {
      for (const { id, name } of [site, api]) {
        await webChat.append({
          personId: mia,
          direction: 'out',
          kind: 'text',
          text: `${requiredPermission} ${name}`,
          requestId: 'r_1',
          requiredPermission,
          projectId: id,
        });
      }

      await webChat.append({
        personId: mia,
        direction: 'out',
        kind: 'text',
        text: `${requiredPermission} both`,
        requestId: 'r_1',
        requiredPermission,
        requiredProjects: [site.id, api.id],
      });
    }

    for (const { id, name } of [site, api]) {
      const approval = await h.services.approvals.create({
        kind: 'command',
        summary: `Deploy ${name}`,
        requestedBy: 'orchestrator',
      });
      await webChat.append({
        personId: mia,
        direction: 'out',
        kind: 'approval',
        text: '',
        parts: [{ type: 'approval', ref: name }],
        approvalId: approval.id,
        projectId: id,
      });
    }

    const rows = await webChat.list(mia);
    assert.deepEqual(
      rows.map(({ kind, text, parts }) => (kind === 'approval' ? parts : text)),
      [
        'job.view site',
        'job.view api',
        'job.view both',
        'job.approve site',
        'queue site',
        [{ type: 'approval', ref: 'site' }],
      ]
    );
    const { unread } = await webChat.readState(mia);
    assert.equal(unread, 6);
  });
});
