import assert from 'node:assert/strict';
import { it } from 'node:test';

import { channelSchema } from '#config/sections/messaging.mjs';
import { forbidden } from '#core/errors.mjs';

import { dms, groups, notify } from './delivery-helpers.mjs';
import { createHarness, GROUP, PHONES } from './fixtures/harness.mjs';

const channel = {
  id: 'wa',
  platform: 'whatsapp',
  group: GROUP,
  groupMessages: ['alerts', 'brief', 'progress', 'approvals'],
};

it('defaults to private and rejects other group message kinds', () => {
  assert.equal(
    channelSchema.parse({ id: 'wa', platform: 'whatsapp' }).groupMessages,
    undefined
  );
  assert.equal(
    channelSchema.safeParse({ ...channel, groupMessages: ['question'] })
      .success,
    false
  );
});

it('posts one approval reference without private details and keeps approval rights', async t => {
  const h = await createHarness({
    channels: [{ ...channel, groupMessages: ['approvals'] }],
  });
  t.after(() => h.stop());
  const approval = await h.services.approvals.create({
    kind: 'command',
    summary: 'Private setup code 123456',
    detail: { command: 'echo private' },
    requestedBy: 'orchestrator',
  });
  await h.settle();
  assert.equal(dms(h).length, 0);
  assert.equal(groups(h).length, 1);
  const [notice] = groups(h);
  assert.ok(notice);
  assert.ok(notice.text.includes(approval.ref));
  assert.match(notice.text, /Request\*?\n/);
  assert.doesNotMatch(notice.text, /123456|private/i);
  const text = `yes ${approval.ref}`;
  await h.receive({ from: PHONES.carol, text });
  const pending = await h.services.approvals.get(approval.id);
  assert.equal(pending.state, 'pending');
  await h.receive({ from: PHONES.bob, text });
  const approved = await h.services.approvals.get(approval.id);
  assert.equal(approved.state, 'approved');
  const [entry] = await h.services.audit.list({ action: 'approval.approve' });
  assert.match(
    String(entry?.data?.shown),
    /^\*\*Request\*\*\nTo do: review approval/
  );
});

it('keeps addressed and orchestrator-written alerts and progress private', async t => {
  const h = await createHarness({
    messaging: { progress: { level: 'normal' } },
    channels: [channel],
  });
  t.after(() => h.stop());
  await notify(h, {
    kind: 'alert',
    text: 'private invite',
    to: ['Alice'],
    dm: true,
  });
  await notify(h, {
    kind: 'progress',
    text: 'personal setup code',
    to: ['Bob'],
  });
  await notify(h, { kind: 'alert', text: 'sign-in link' });
  assert.equal(groups(h).length, 0);
  assert.equal(dms(h).length, 3);
});

it('shares only event summaries and counts, even with DMs disabled', async t => {
  const h = await createHarness({
    channels: [{ ...channel, dm: false }],
    messaging: { progress: { level: 'normal', dailyBrief: '00:00' } },
  });
  t.after(() => h.stop());
  await h.services.eventsLog.append('job.failed', {
    data: {
      jobId: 'j_01AAAAAAAAAAAAAAAAAAAAAC3',
      title: 'private',
      error: 'setup code 123456',
    },
  });
  await h.services.eventsLog.append('alert', {
    data: {
      level: 'error',
      kind: 'security',
      text: 'private sign-in https://example.org/invite',
    },
  });
  await h.settle();
  await h.hub.progress.flush();
  await h.hub.sendBrief();
  await h.hub.drainOutbox();
  const posts = groups(h).map(item => item.text);
  assert.equal(posts.length, 3);
  assert.match(posts.join(' '), /Failed: job `AAAAC3`/);
  assert.match(
    posts.join(' '),
    /Critical alert \(security\)\. Details are under Alerts on the dashboard\./
  );
  assert.match(posts.join(' '), /Daily brief/);
  assert.doesNotMatch(posts.join(' '), /private|123456|example.org/);
});

it('retries only failed groups and leaves unselected channels private', async t => {
  const h = await createHarness({
    messaging: { progress: { level: 'normal' } },
    channels: [
      channel,
      { ...channel, id: 'second' },
      { ...channel, id: 'third', groupMessages: ['brief'] },
    ],
  });
  t.after(() => h.stop());
  h.platform().memory.failSends(1);
  await h.services.eventsLog.append('alert', {
    data: { level: 'warn', text: 'private' },
  });
  await h.settle();
  assert.equal(groups(h).length, 0);
  assert.equal(groups(h, 'second').length, 1);
  assert.equal(dms(h, 'third').length, 1);
  h.clock.advance(61000);
  await h.hub.drainOutbox();
  assert.equal(groups(h).length, 1);
  assert.equal(groups(h, 'second').length, 1);
  assert.equal(dms(h, 'third').length, 1);
});

it('keeps delivery private without a group and respects the progress switch', async t => {
  const h = await createHarness({
    channels: [
      { ...channel, group: null },
      { ...channel, id: 'quiet', progress: false },
    ],
    messaging: { progress: { level: 'normal', dailyBrief: '00:00' } },
  });
  t.after(() => h.stop());
  await h.services.eventsLog.append('job.succeeded', {
    data: { title: 'private' },
  });
  await h.hub.progress.idle();
  await h.hub.progress.flush();
  await h.hub.sendBrief();
  await h.hub.drainOutbox();
  assert.equal(dms(h).length, 2);
  assert.equal(groups(h).length, 0);
  assert.equal(h.sent('quiet').length, 0);
});

const refusals = {
  'a removed bot': forbidden('the bot was removed from the group'),
  'a Telegram refusal': Object.assign(new Error('chat not found'), {
    error_code: 400,
  }),
  'a WhatsApp refusal': Object.assign(new Error('item-not-found'), {
    data: 404,
    output: { statusCode: 500 },
  }),
  'a Discord refusal': Object.assign(new Error('Unknown Channel'), {
    status: 404,
  }),
  'a Slack refusal': Object.assign(new Error('is_archived'), {
    code: 'slack_webapi_platform_error',
    data: { error: 'is_archived' },
  }),
};

for (const [name, refusal] of Object.entries(refusals)) {
  it(`sends privately when the group post meets ${name}`, async t => {
    const h = await createHarness({
      messaging: { notifications: { defaults: { errors: 'immediate' } } },
      channels: [channel],
    });
    t.after(() => h.stop());
    const post = t.mock.method(h.platform(), 'sendGroup', async () => {
      throw refusal;
    });
    await h.services.eventsLog.append('alert', {
      data: { level: 'error', text: 'disk full' },
    });
    await h.settle();
    assert.equal(post.mock.callCount(), 1);
    assert.equal(dms(h).length, 1);
    assert.match(dms(h)[0]?.text ?? '', /disk full/);
    h.clock.advance(61000);
    await h.hub.drainOutbox();
    assert.equal(post.mock.callCount(), 1);
    assert.equal(dms(h).length, 1);
  });
}

const passing = {
  'a rate limit': Object.assign(new Error('Too Many Requests'), {
    error_code: 429,
  }),
  'a server fault': Object.assign(new Error('Bad Gateway'), { status: 502 }),
  'a closed socket': Object.assign(new Error('Connection Closed'), {
    output: { statusCode: 428 },
  }),
  'a lost network': new TypeError('fetch failed'),
  'a busy Slack': Object.assign(new Error('internal_error'), {
    code: 'slack_webapi_platform_error',
    data: { error: 'internal_error' },
  }),
};

for (const [name, failure] of Object.entries(passing)) {
  it(`retries the group after ${name}`, async t => {
    const h = await createHarness({
      messaging: { notifications: { defaults: { errors: 'immediate' } } },
      channels: [channel],
    });
    t.after(() => h.stop());
    const post = t.mock.method(h.platform(), 'sendGroup', async () => {
      throw failure;
    });
    await h.services.eventsLog.append('alert', {
      data: { level: 'error', text: 'disk full' },
    });
    await h.settle();
    assert.equal(dms(h).length, 0);
    post.mock.restore();
    h.clock.advance(61000);
    await h.hub.drainOutbox();
    assert.equal(groups(h).length, 1);
    assert.equal(dms(h).length, 0);
  });
}
