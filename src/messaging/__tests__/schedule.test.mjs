import assert from 'node:assert/strict';
import { it } from 'node:test';

import { messagingSchema } from '#config/sections/messaging.mjs';
import { MINUTE_MS } from '#core/constants.mjs';

import { dms, groups } from './delivery-helpers.mjs';
import { createHarness, GROUP } from './fixtures/harness.mjs';

it('rejects invalid notification rules and times', () => {
  for (const notifications of [
    { defaults: { usage: '0m' } },
    { channels: { wa: { group: { errors: '1441m' } } } },
    { quietEnd: '24:00' },
    { reminderMinutes: -1 },
    { defaults: { other: 'never' } },
  ]) {
    assert.equal(messagingSchema.safeParse({ notifications }).success, false);
  }
});

it('defaults to human requests and errors without progress, broadcasts or the daily brief', async t => {
  const h = await createHarness({
    messaging: { progress: { dailyBrief: '00:00' } },
  });
  t.after(() => h.stop());
  const { eventsLog, requests } = h.services;
  await eventsLog.append('job.succeeded', { data: { title: 'Done' } });
  await eventsLog.append('alert', {
    data: {
      broadcast: true,
      kind: 'orchestrator.usage_restored',
      level: 'info',
      text: 'resumed',
    },
  });
  await eventsLog.append('alert', {
    data: { level: 'error', text: 'Disk full' },
  });
  await requests.post({
    text: 'What is next?',
    source: 'mcp',
    fromLabel: 'worker',
  });
  await requests.post({
    text: 'May I deploy?',
    source: 'mcp',
    fromLabel: 'worker',
  });
  await h.hub.sendBrief();
  await h.settle();
  await h.hub.progress.flush();
  assert.equal(dms(h).length, 2);
  const messages = dms(h)
    .map(m => m.text)
    .join(' ');
  assert.match(messages, /Disk full/);
  assert.match(messages, /answer it under Requests/);
});

for (const group of [false, true]) {
  it(`batches attention warnings and counts repeats in ${group ? 'group' : 'private'} digests`, async t => {
    const h = await createHarness({
      channels: [
        {
          id: 'wa',
          platform: 'whatsapp',
          group: GROUP,
          groupMessages: group ? ['alerts'] : [],
        },
      ],
    });
    t.after(() => h.stop());
    const warn = (
      /** @type {string} */ kind,
      /** @type {string} */ alertTitle
    ) =>
      h.services.eventsLog.append('alert', {
        data: { kind, level: 'warn', alertTitle },
      });
    await warn('merge.no-local-checks', 'No local merge checks selected');
    await h.settle();
    h.clock.advance(30 * MINUTE_MS);
    await warn('merge.no-local-checks', 'No local merge checks selected');
    await warn('merge.failure', 'Merge failed');
    await h.settle();
    assert.deepEqual(h.sent(), []);
    h.clock.advance(29 * MINUTE_MS);
    await h.hub.drainOutbox();
    assert.deepEqual(h.sent(), []);
    h.clock.advance(MINUTE_MS);
    await h.hub.drainOutbox();
    const sent = group ? groups(h) : dms(h);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].text.match(/2 occurrences/g)?.length, 1);
    if (group) {
      assert.doesNotMatch(sent[0].text, /No local merge checks|Merge failed/);
    } else {
      assert.equal(
        sent[0].text.match(/No local merge checks selected/g)?.length,
        1
      );
      assert.match(sent[0].text, /Merge failed/);
    }
    h.clock.advance(MINUTE_MS);
    await h.hub.drainOutbox();
    assert.equal((group ? groups(h) : dms(h)).length, 1);
  });
}

it('delivers daily items at 11:00 local time when the overview is disabled', async t => {
  const h = await createHarness({
    messaging: {
      progress: { dailyBrief: null },
      notifications: { defaults: { brief: 'daily', warnings: 'daily' } },
    },
  });
  t.after(() => h.stop());
  await h.services.settings.update('instance', { timezone: 'Europe/Berlin' });
  await h.hub.reconcile();
  h.clock.advance(Date.UTC(2026, 11, 12, 9, 59) - h.clock.now());
  await h.services.eventsLog.append('alert', {
    data: { level: 'warn', text: 'Before' },
  });
  await h.settle();
  assert.deepEqual(h.sent(), []);
  h.clock.advance(MINUTE_MS);
  await h.settle();
  assert.equal(dms(h).length, 1);
  assert.match(dms(h)[0].text, /Before/);
  assert.doesNotMatch(dms(h)[0].text, /Last 24 h/);
  await h.services.eventsLog.append('alert', {
    data: { level: 'warn', text: 'After' },
  });
  await h.settle();
  assert.equal(dms(h).length, 1);
  h.clock.advance(24 * 60 * MINUTE_MS);
  await h.settle();
  assert.equal(dms(h).length, 2);
  assert.match(dms(h)[1].text, /After/);
});

it('combines delayed activity per route, preserving public summaries and opt-outs', async t => {
  const h = await createHarness({
    channels: [
      {
        id: 'wa',
        platform: 'whatsapp',
        group: GROUP,
        groupMessages: ['progress', 'alerts'],
      },
    ],
    messaging: {
      notifications: {
        defaults: { finished: 'never', warnings: 'never' },
        channels: {
          wa: { group: { finished: '15m' }, dm: { warnings: '5m' } },
        },
      },
    },
  });
  t.after(() => h.stop());
  for (const title of ['private A', 'private B']) {
    await h.services.eventsLog.append('job.succeeded', { data: { title } });
    await h.services.eventsLog.append('alert', {
      data: { level: 'warn', text: title },
    });
    await h.settle();
    h.clock.advance(1);
  }
  assert.deepEqual(h.sent(), []);
  h.clock.advance(5 * MINUTE_MS);
  await h.hub.drainOutbox();
  assert.equal(dms(h).length, 1);
  assert.match(dms(h)[0].text, /private A[\s\S]*private B/);
  assert.equal(groups(h).length, 0);
  h.clock.advance(10 * MINUTE_MS);
  await h.hub.drainOutbox();
  assert.equal(groups(h).length, 1);
  assert.doesNotMatch(groups(h)[0].text, /private/);
  assert.equal(groups(h)[0].text.match(/Done/g)?.length, 2);
  assert.equal(dms(h).length, 1);
});

it('defers daily and immediate notices across midnight in the instance zone', async t => {
  const h = await createHarness({
    messaging: {
      progress: { dailyBrief: '06:00' },
      notifications: {
        defaults: { finished: 'daily' },
        quietStart: '22:00',
        quietEnd: '07:00',
      },
    },
  });
  t.after(() => h.stop());
  await h.services.settings.update('instance', { timezone: 'Europe/Berlin' });
  await h.hub.reconcile();
  h.clock.advance(Date.UTC(2026, 11, 12, 21) - h.clock.now());
  await h.services.eventsLog.append('job.succeeded', {
    data: { jobId: 'j_01AAAAAAAAAAAAAAAAAAAAAB2', title: 'Fixed' },
  });
  await h.services.eventsLog.append('alert', {
    data: { level: 'error', text: 'Disk full' },
  });
  await h.settle();
  h.clock.advance(8 * 60 * MINUTE_MS);
  await h.hub.drainOutbox();
  assert.deepEqual(h.sent(), []);
  h.clock.advance(60 * MINUTE_MS);
  await h.hub.drainOutbox();
  assert.equal(dms(h).length, 2);
  assert.match(
    dms(h)
      .map(m => m.text)
      .join(' '),
    /Daily brief[\s\S]*Fixed/
  );
});

it('paces reminders from the last successful delivery', async t => {
  const h = await createHarness({
    messaging: { notifications: { reminderMinutes: 120 } },
  });
  t.after(() => h.stop());
  const approval = await h.services.approvals.createDecision(
    {
      title: 'Choose',
      context: 'Which one?',
      options: [
        { label: 'Now', consequence: 'Proceed' },
        { label: 'Later', consequence: 'Wait' },
      ],
      expires_in: 86_400,
    },
    { by: 'token:orchestrator' }
  );
  await h.settle();
  assert.equal(dms(h).length, 1);
  await h.services.eventsLog.append('approval.requested', {
    data: { approvalId: approval.id },
  });
  await h.settle();
  assert.equal(dms(h).length, 1);
  for (const [minutes, count] of [
    [60, 1],
    [60, 2],
    [120, 2],
    [120, 3],
    [240, 3],
    [240, 4],
  ]) {
    h.clock.advance(minutes * MINUTE_MS);
    await h.services.eventsLog.append('approval.requested', {
      data: { approvalId: approval.id, reminder: true },
    });
    await h.settle();
    assert.equal(dms(h).length, count);
  }
});

it('rechecks pending approvals and delivery settings before sending a digest', async t => {
  const h = await createHarness({
    messaging: {
      notifications: { defaults: { approvals: '30m', finished: '30m' } },
    },
  });
  t.after(() => h.stop());
  const approval = await h.services.approvals.create({
    kind: 'command',
    summary: 'Temporary',
    requestedBy: 'orchestrator',
  });
  await h.services.eventsLog.append('job.succeeded', {
    data: { title: 'Private job' },
  });
  await h.settle();
  assert.deepEqual(h.sent(), []);
  await h.services.settings.update('messaging', {
    notifications: { defaults: { finished: 'never' } },
  });
  await h.hub.reconcile();
  h.clock.advance(30 * MINUTE_MS);
  assert.ok(h.clock.now() >= approval.expiresAt);
  await h.hub.drainOutbox();
  assert.deepEqual(h.sent(), []);
});

it('includes daily items and the overview in a single scheduled delivery', async t => {
  const h = await createHarness({
    messaging: {
      progress: { dailyBrief: '09:00' },
      notifications: { defaults: { brief: 'daily', finished: 'daily' } },
    },
  });
  t.after(() => h.stop());
  h.clock.advance(Date.UTC(2026, 11, 12, 8, 50) - h.clock.now());
  await h.services.eventsLog.append('job.succeeded', {
    data: { jobId: 'j_01AAAAAAAAAAAAAAAAAAAAAB2', title: 'Fixed' },
  });
  await h.settle();
  assert.deepEqual(h.sent(), []);
  h.clock.advance(10 * MINUTE_MS);
  await h.hub.drainOutbox();
  await h.hub.sendBrief();
  await h.hub.drainOutbox();
  assert.equal(dms(h).length, 1);
  assert.match(dms(h)[0].text, /Fixed/);
  assert.match(dms(h)[0].text, /Last 24 h/);
});
