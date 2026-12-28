import assert from 'node:assert/strict';
import { it } from 'node:test';

import { MINUTE_MS } from '#core/constants.mjs';
import { createLogger } from '#core/logger.mjs';
import { createProject } from '#test/services.mjs';

import { formatMessage } from '../format.mjs';
import { notifyMentions } from '../mentions.mjs';
import { deliverInbox } from '../notification-delivery.mjs';
import { enqueueNotification } from '../outbox.mjs';
import { headerKey, localizeTimes, plainText } from '../style.mjs';
import { dms } from './delivery-helpers.mjs';
import { createHarness } from './fixtures/harness.mjs';
import { linkChat } from './fixtures/link-chat.mjs';

/** @import { PlatformName } from '../types.d.ts' */

const at = Date.UTC(2026, 11, 28, 13, 5);

/** @param {Parameters<typeof formatMessage>[1]['kind']} kind - Kind
 * @param {string} text - Body
 * @param {object} [extra] - Category and ref
 * @param {PlatformName} [platform] - Where it goes
 * @returns {string} The rendering in Berlin
 */
const render = (kind, text, extra = {}, platform = 'whatsapp') =>
  formatMessage(platform, {
    kind,
    text,
    at,
    timezone: 'Europe/Berlin',
    ...extra,
  });

it('renders every category in one shape with its own emoji', () => {
  const goldens = [
    [
      render('approval', 'x\nTo do: answer `yes K7Q2`.', {
        category: 'approvals',
        ref: 'K7Q2',
      }),
      '🔐 *Approval needed*\nx\nTo do: answer `yes K7Q2`.\n\n_ref K7Q2 · 14:05 CET_',
    ],
    [
      render('expired', 'Approval `K7Q2` expired.', { category: 'progress' }),
      '🔐 *Approval update*\nApproval `K7Q2` expired.\n\n_14:05 CET_',
    ],
    [
      render('question', 'Which branch?', { category: 'questions' }),
      '❓ *Question*\nWhich branch?\n\n_14:05 CET_',
    ],
    [
      render('alert', 'Disk full', { category: 'errors' }),
      '⛔ *Error*\nDisk full\n\n_14:05 CET_',
    ],
    [
      render('alert', 'Disk at 80%', { category: 'warnings' }),
      '⚠️ *Warning*\nDisk at 80%\n\n_14:05 CET_',
    ],
    [
      render('progress', 'Done: job `abc123` Fix', { category: 'finished' }),
      '✅ *Job done*\nDone: job `abc123` Fix\n\n_14:05 CET_',
    ],
    [
      render('progress', 'Failed: job `abc123` Fix', { category: 'failed' }),
      '❌ *Job failed*\nFailed: job `abc123` Fix\n\n_14:05 CET_',
    ],
    [
      render('info', '✅ Done: job `abc123`\n❌ Failed: job `def456`', {
        digest: true,
      }),
      '🗂️ *Digest*\n✅ Done: job `abc123`\n❌ Failed: job `def456`\n\n_14:05 CET_',
    ],
    [
      render('info', 'Ready when you are.', { category: 'messages' }),
      '💬 *Message*\nReady when you are.\n\n_14:05 CET_',
    ],
    [render('reply', 'Yes.'), '💬 *Reply*\nYes.\n\n_14:05 CET_'],
    [
      render('brief', 'body', { category: 'brief' }),
      '☀️ *Daily brief*\nbody\n\n_14:05 CET_',
    ],
    [
      render('alert', 'Disk full', { category: 'errors' }, 'telegram'),
      '⛔ <b>Error</b>\nDisk full\n\n<i>14:05 CET</i>',
    ],
    [
      render('alert', 'Disk full', { category: 'errors' }, 'discord'),
      '⛔ **Error**\nDisk full\n\n_14:05 CET_',
    ],
    [
      render('alert', 'Disk full', { category: 'errors' }, 'slack'),
      '⛔ *Error*\nDisk full\n\n_14:05 CET_',
    ],
    [render('reply', 'Yes.', {}, 'web'), 'Yes.'],
  ];
  for (const [actual, expected] of goldens) {
    assert.equal(actual, expected);
  }
});

it('keeps one emoji for each header', () => {
  assert.equal(headerKey({ kind: 'info', category: 'usage' }), 'usage');
  assert.equal(
    headerKey({ kind: 'info', replyTo: { wa: '1' }, category: 'progress' }),
    'outcome'
  );
  assert.equal(headerKey({ kind: 'alert' }), 'errors');
  assert.equal(headerKey({ kind: 'info', replyTo: {} }), 'messages');
});

it('shows times in the instance zone and drops emoji an agent wrote', () => {
  assert.equal(
    localizeTimes(
      'resets 2026-12-28 23:30 UTC, `2026-12-28 23:30 UTC`',
      'Europe/Berlin'
    ),
    'resets 2026-12-29 00:30 CET, `2026-12-28 23:30 UTC`'
  );
  assert.equal(
    plainText('🚀 Shipped ✅ ACME™ `echo ✅` 👩‍💻 done'),
    'Shipped ACME™ `echo ✅` done'
  );
  assert.equal(plainText('🚀'), '🚀');
  assert.equal(plainText('Ready. ✅\nNext 🚀 🎉'), 'Ready.\nNext');
  assert.equal(plainText('a ↔ b ✔ done ☝🏽 ⚠️'), 'a ↔ b ✔ done');
  assert.equal(plainText('Care 🏳️‍🌈 👨‍⚕️ ❤️‍🔥'), 'Care');
});

it('strips many spaced emoji without backtracking', () => {
  const emoji = plainText(`checks${'  ✅'.repeat(40)}  passed`);
  assert.doesNotMatch(emoji, /✅/);
  assert.match(emoji, /^checks +passed$/);
  const spaces = `a${' '.repeat(100_000)}b`;
  const started = performance.now();
  assert.equal(plainText(spaces), spaces);
  plainText(`checks${'  ✅'.repeat(50_000)}  passed`);
  assert.ok(performance.now() - started < 2000);
  assert.equal(plainText('one ✅ ❌ \ntwo  ✅  '), 'one\ntwo   ');
});

it('holds addressed notes and mentions to the schedule', async t => {
  const h = await createHarness({
    messaging: {
      notifications: { quietStart: '23:00', quietEnd: '01:00' },
    },
  });
  t.after(() => h.stop());
  const { services } = h;
  const bob = await services.people.get('Bob');
  const alice = await services.people.get('Alice');
  await enqueueNotification(
    services,
    { text: '🎉 All merged', to: ['Alice'] },
    { now: h.clock.now() }
  );
  await notifyMentions(
    { services, clock: h.clock },
    `ping <@${alice.id}>`,
    bob.id
  );
  await h.settle();
  assert.deepEqual(h.sent(), []);
  h.clock.advance(61 * MINUTE_MS);
  await h.hub.drainOutbox();
  const texts = dms(h)
    .map(item => item.text)
    .join('\n');
  assert.match(texts, /All merged/);
  assert.doesNotMatch(texts, /🎉/);
});

it('never sends what the messages category excludes', async t => {
  const h = await createHarness({
    messaging: { notifications: { defaults: { messages: 'never' } } },
  });
  t.after(() => h.stop());
  await enqueueNotification(
    h.services,
    { text: 'FYI', to: ['role:owner'] },
    { now: h.clock.now() }
  );
  await h.settle();
  assert.deepEqual(h.sent(), []);
});

for (const [rule, held, sent] of /** @type {const} */ ([
  ['never', 0, 0],
  ['30m', 0, 1],
  ['immediate', 1, 1],
])) {
  it(`holds the inbox digest to a ${rule} rule`, async t => {
    const h = await createHarness({
      channels: [
        {
          id: 'tg',
          platform: 'telegram',
          secrets: { botToken: '123:abc' },
        },
      ],
      messaging: {
        notifications: { defaults: { failed: rule } },
      },
    });
    t.after(() => h.stop());
    const { services, clock, hub } = h;
    const bob = await services.people.get('Bob');
    await linkChat(h, bob.id, 'tg', { from: '456', chatId: '456' });
    h.sent('tg').length = 0;
    const project = await createProject(services, 'app');
    const job = await services.queue.enqueue(
      { project: project.id, title: 'Build', prompt: 'work' },
      { by: 'test' }
    );
    await services.queue.park(job.id, { by: 'test' });
    await services.kv.set('notification-delivery', `person:${bob.id}`, {
      action: 'delivery',
      kinds: ['job'],
      channels: ['telegram'],
      start: 0,
      end: 0,
    });
    const deps = {
      services,
      clock,
      hub,
      log: createLogger({ level: 'silent' }),
    };
    await deliverInbox(deps);
    assert.equal(dms(h, 'tg').length, held);
    clock.advance(31 * MINUTE_MS);
    await deliverInbox(deps);
    assert.equal(dms(h, 'tg').length, sent);
    for (const item of dms(h, 'tg')) {
      assert.match(item.text, /^🗂️ .*Digest.*\n❌ /);
    }
  });
}
