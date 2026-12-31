import assert from 'node:assert/strict';
import { it } from 'node:test';

import { messagingSchema } from '#config/sections/messaging.mjs';
import { MINUTE_MS } from '#core/constants.mjs';
import { createProject } from '#test/services.mjs';

import { OUTBOX_NAMESPACE } from '../constants.mjs';
import { REMINDERS } from '../schedule.mjs';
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

it('tells nobody about routine events or the daily brief unless a rule turns them on', async t => {
  const h = await createHarness({
    messaging: { progress: { dailyBrief: '00:00' } },
  });
  t.after(() => h.stop());
  const { eventsLog, requests } = h.services;
  await eventsLog.append('job.succeeded', { data: { title: 'Done' } });
  for (const type of ['job.failed', 'job.parked']) {
    await eventsLog.append(type, {
      data: { title: 'Broken', error: 'exit 1' },
    });
  }
  await eventsLog.append('orchestrator.state', { data: { state: 'stale' } });
  for (const level of ['critical', 'error', 'warn', 'info']) {
    await eventsLog.append('alert', {
      data: {
        broadcast: true,
        kind: level === 'info' ? 'orchestrator.usage_restored' : 'disk',
        level,
        text: 'Disk full',
      },
    });
  }
  for (const text of ['What is next?', 'May I deploy?']) {
    await requests.post({ text, source: 'mcp', fromLabel: 'worker' });
  }
  await h.hub.sendBrief();
  await h.settle();
  await h.hub.progress.flush();
  h.clock.advance(61 * MINUTE_MS);
  await h.hub.drainOutbox();
  assert.equal(dms(h).length, 1);
  assert.match(dms(h)[0]?.text ?? '', /answer it under Requests/);
});

it('sends what a saved rule turns on, the daily brief included', async t => {
  const h = await createHarness({
    messaging: {
      progress: { dailyBrief: '00:00' },
      notifications: {
        defaults: { failed: 'immediate', brief: 'immediate' },
      },
    },
  });
  t.after(() => h.stop());
  await h.services.eventsLog.append('job.failed', {
    data: { title: 'Broken', error: 'exit 1' },
  });
  await h.hub.sendBrief();
  await h.settle();
  const messages = dms(h).map(item => item.text);
  assert.equal(messages.length, 2);
  assert.match(messages.join(' '), /Job failed/);
  assert.match(messages.join(' '), /Last 24 h/);
});

for (const [group, broadcast, presets] of /** @type {const} */ ([
  [false, false, ['normal', 'verbose']],
  [true, true, ['quiet', 'normal', 'verbose']],
])) {
  it(`preserves rollback presets and counts main twice and release once in ${group ? 'group' : 'private'} warning digests (broadcast ${broadcast})`, async t => {
    const h = await createHarness({
      messaging: { notifications: { defaults: { warnings: '60m' } } },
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
    const project = await createProject(h.services, 'private-project');
    const warn = (/** @type {string} */ base) =>
      h.services.eventsLog.append('alert', {
        subject: { kind: 'project', id: project.id },
        data: {
          kind: 'merge.no-local-checks',
          projectId: project.id,
          level: 'warn',
          alertTitle: 'No local merge checks selected',
          broadcast,
          text: `${project.name}/${base} has standing approval with no local checks.`,
          details: { base },
        },
      });
    await warn('main');
    await h.settle();
    const keys = await h.services.kv.keys(OUTBOX_NAMESPACE);
    assert.equal(keys.length, 1);
    const queued = await h.services.kv.get(OUTBOX_NAMESPACE, keys[0]);
    assert.deepEqual(queued.schedule.presets, presets);
    h.clock.advance(30 * MINUTE_MS);
    await warn('main');
    await warn('release');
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
      assert.equal(sent[0].text.match(/Details are under Alerts/g)?.length, 2);
      assert.doesNotMatch(
        sent[0].text,
        /private-project|\bmain\b|\brelease\b|No local merge checks/
      );
    } else {
      assert.equal(
        sent[0].text.match(/No local merge checks selected/g)?.length,
        2
      );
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
        defaults: { finished: 'daily', errors: 'immediate' },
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

for (const reminderMinutes of [120, 240]) {
  it(`keeps a rollback-readable timestamp while backing off a ${reminderMinutes}-minute reminder`, async t => {
    const h = await createHarness({
      messaging: { notifications: { reminderMinutes } },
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
    const alice = await h.services.people.get('Alice');
    const key = `dm:${alice.id}:${approval.id}`;
    let deliveredAt = h.clock.now();
    const initial = await h.services.kv.get(REMINDERS, key);
    assert.equal(initial, deliveredAt);
    await h.services.eventsLog.append('approval.requested', {
      data: { approvalId: approval.id },
    });
    await h.settle();
    assert.equal(dms(h).length, 1);
    const steps =
      reminderMinutes === 120
        ? [
            [60, 1],
            [60, 2],
            [120, 2],
            [120, 3],
            [240, 3],
            [240, 4],
          ]
        : [
            [60, 1],
            [180, 2],
            [240, 2],
            [240, 3],
          ];
    let previous = 1;
    for (const [minutes, count] of steps) {
      h.clock.advance(minutes * MINUTE_MS);
      await h.services.eventsLog.append('approval.requested', {
        data: { approvalId: approval.id, reminder: true },
      });
      await h.settle();
      assert.equal(dms(h).length, count);
      if (count > previous) {
        deliveredAt = h.clock.now();
      }
      const saved = await h.services.kv.get(REMINDERS, key);
      assert.equal(saved, deliveredAt);
      previous = count;
    }

    await h.services.settings.update('messaging', {
      notifications: { reminderMinutes: 0 },
    });
    await h.hub.reconcile();
    h.clock.advance(30 * MINUTE_MS);
    await h.services.eventsLog.append('approval.requested', {
      data: { approvalId: approval.id, reminder: true },
    });
    await h.settle();
    assert.equal(dms(h).length, previous);
    const queued = await h.services.kv.keys(OUTBOX_NAMESPACE);
    assert.deepEqual(queued, []);
  });
}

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
