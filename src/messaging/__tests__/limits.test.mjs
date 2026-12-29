/** Ways a notice once slipped past a rule, a limit or quiet hours. */
import assert from 'node:assert/strict';
import { it } from 'node:test';

import { MINUTE_MS } from '#core/constants.mjs';

import { enqueueInternal, enqueueNotification } from '../outbox.mjs';
import { REMINDERS } from '../schedule.mjs';
import { dms, groups } from './delivery-helpers.mjs';
import { createHarness, GROUP, PHONES } from './fixtures/harness.mjs';

/** @import { Harness } from './fixtures/harness.mjs' */

/** @param {Harness} h - Test hub
 * @param {number} minutes - Time until next pass
 */
const drain = async (h, minutes) => {
  h.clock.advance(minutes * MINUTE_MS);
  await h.hub.drainOutbox();
};

for (const route of ['group', 'DM']) {
  for (const kind of /** @type {const} */ (['alert', 'approval', 'question'])) {
    // Only approvals and alerts have a group form that skips the budgets.
    if (route === 'group' && kind === 'question') {
      continue;
    }
    it(`delivers a mixed ${route} digest's ${kind} while progress is rate limited`, async t => {
      const group = route === 'group';
      const h = await createHarness({
        channels: [
          {
            id: 'wa',
            platform: 'whatsapp',
            group: GROUP,
            groupMessages: group ? ['progress', 'alerts', 'approvals'] : [],
          },
        ],
        messaging: {
          web: { enabled: false },
          rateLimit: { perHour: 1 },
          notifications: {
            defaults: {
              finished: 'immediate',
              progress: '1m',
              errors: '1m',
              approvals: '1m',
              questions: '1m',
            },
          },
        },
      });
      t.after(() => h.stop());
      const sent = () =>
        group ? groups(h) : dms(h).filter(m => m.to === PHONES.alice);
      for (const category of /** @type {const} */ (['finished', 'progress'])) {
        await enqueueInternal(
          h.services,
          {
            kind: 'progress',
            category,
            text: category,
            ...(group ? { groupText: category } : { to: ['Alice'] }),
          },
          h.clock.now()
        );
        if (category === 'finished') {
          await drain(h, 0);
          assert.equal(sent().length, 1);
        }
      }
      let expected = 'Service offline';
      if (kind === 'approval') {
        const approval = await h.services.approvals.create({
          kind: 'command',
          summary: 'Private setup',
          requestedBy: 'orchestrator',
          timeoutSec: 600,
        });
        expected = approval.ref;
        await h.settle();
      } else {
        await enqueueInternal(
          h.services,
          {
            kind,
            category: kind === 'alert' ? 'errors' : 'questions',
            text: group ? 'Private details' : expected,
            ...(group
              ? { groupText: expected, alertEventId: 1 }
              : { to: ['Alice'] }),
          },
          h.clock.now()
        );
      }
      await drain(h, 1);
      assert.equal(sent().length, 2);
      assert.ok(sent()[1].text.includes(expected));
      assert.doesNotMatch(sent()[1].text, /progress|Private details/);
      await drain(h, 59);
      assert.equal(sent().length, 3);
      assert.match(sent()[2].text, /progress/);
      assert.ok(!sent()[2].text.includes(expected));
    });
  }
}

it('applies the current preset to a notice already waiting', async t => {
  const h = await createHarness({
    messaging: {
      web: { enabled: false },
      progress: { level: 'normal', dailyBrief: null },
      notifications: { quietStart: '22:00', quietEnd: '07:00' },
    },
  });
  t.after(() => h.stop());
  h.clock.advance(Date.UTC(2026, 11, 12, 23) - h.clock.now());
  await enqueueNotification(
    h.services,
    { text: 'Routine note' },
    { now: h.clock.now() }
  );
  await h.hub.drainOutbox();
  assert.deepEqual(h.sent(), []);
  await h.services.settings.update('messaging', {
    progress: { level: 'attention', dailyBrief: null },
  });
  await h.hub.reconcile();
  await drain(h, 8 * 60);
  assert.deepEqual(h.sent(), []);
});

it('sends a manual brief to the group during quiet hours', async t => {
  const h = await createHarness({
    channels: [
      {
        id: 'wa',
        platform: 'whatsapp',
        group: GROUP,
        groupMessages: ['brief'],
      },
    ],
    messaging: {
      web: { enabled: false },
      notifications: { quietStart: '00:00', quietEnd: '23:59' },
    },
  });
  t.after(() => h.stop());
  h.clock.advance(Date.UTC(2026, 11, 12, 3) - h.clock.now());
  await enqueueInternal(
    h.services,
    { kind: 'brief', text: 'Full brief', groupText: 'Short brief' },
    h.clock.now()
  );
  await h.hub.drainOutbox();
  assert.equal(groups(h).length, 1);
});

for (const frequency of ['immediate', '1m']) {
  it(`does not resend a ${frequency} approval when its reminder time cannot be saved`, async t => {
    const h = await createHarness({
      messaging: {
        web: { enabled: false },
        notifications: { defaults: { approvals: frequency } },
      },
    });
    t.after(() => h.stop());
    const { kv } = h.services;
    const set = kv.set.bind(kv);
    t.mock.method(
      kv,
      'set',
      /** @type {typeof kv.set} */ (
        async (...args) => {
          if (args[0] === REMINDERS) {
            throw new Error('store unavailable');
          }
          return set(...args);
        }
      )
    );
    await h.services.approvals.create({
      kind: 'command',
      summary: 'Once',
      requestedBy: 'orchestrator',
    });
    await h.settle();
    await drain(h, 1);
    const first = h.sent().length;
    assert.ok(first > 0);
    await drain(h, 1);
    await drain(h, 1);
    assert.equal(h.sent().length, first);
  });
}
