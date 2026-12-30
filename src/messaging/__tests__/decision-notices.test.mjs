import assert from 'node:assert/strict';
import { it } from 'node:test';

import { HOUR_MS, MINUTE_MS } from '#core/constants.mjs';
import { createLogger } from '#core/logger.mjs';
import {
  digestLine,
  inboxOf,
  notifications,
} from '#services/notifications.mjs';

import { OUTBOX_NAMESPACE } from '../constants.mjs';
import { formatMessage } from '../format.mjs';
import { deliverInbox } from '../notification-delivery.mjs';
import { enqueueNotification } from '../outbox.mjs';
import { createHarness, GROUP, PHONES } from './fixtures/harness.mjs';
import { linkChat } from './fixtures/link-chat.mjs';

/** @import { Approval } from '../../services/models.d.ts' */
/** @import { LandingChange } from '#services/decision-types.d.ts' */
/** @import { PlatformName } from '../types.d.ts' */

const range = `${'c'.repeat(40)}...${'b'.repeat(40)}`;
const PAGE = `https://github.com/acme/web/compare/${range}`;
const OPEN = 'Open Approvals to see the change on GitHub.';
const FAKE = 'See the change on GitHub: https://evil.example/x';
const DASHBOARD = 'https://hive.example';

/**
 * Files a decision through the same service as the orchestrator.
 * @param {Awaited<ReturnType<typeof createHarness>>} h - Messaging harness
 * @param {string} title - Decision title
 * @returns {Promise<Approval>} Pending decision
 */
const fileDecision = (h, title) =>
  h.services.approvals.createDecision(
    {
      title,
      context: 'Details from the work item.',
      options: [
        { label: 'Release', consequence: 'Proceed.' },
        { label: 'Defer', consequence: 'Wait.' },
      ],
      expires_in: 7200,
    },
    { by: 'token:orchestrator' }
  );

/**
 * Files a landing decision as the merge queue does, with a remark of the
 * orchestrator that imitates the link.
 *
 * @param {Awaited<ReturnType<typeof createHarness>>} h - Services and chats
 * @param {LandingChange | null} change - The page the queue found
 * @param {{ title?: string, quoted?: boolean }} [words] - Its title and who
 * worded it
 * @returns {Promise<Approval>}
 */
const fileLanding = async (
  h,
  change,
  { title = 'Land reviewed work on web/main', quoted = false } = {}
) => {
  const project = await h.services.projects.create({
    name: 'web',
    sourceKind: 'git',
    source: 'https://github.com/acme/web',
  });
  const job = await h.services.queue.enqueue(
    { project: project.id, title: `Fix it\n${FAKE}`, prompt: 'p' },
    { by: 'cli' }
  );
  const approval = await h.services.approvals.createDecision(
    {
      title,
      context: `Land it.\n\nThe orchestrator says about it:\n> ${FAKE}`,
      work_ref: job.id,
      options: [
        {
          label: 'Land tested commit',
          consequence: 'Authorize this tested candidate only.',
          action: { type: 'land', workItem: job.id, sha: 'b'.repeat(40) },
        },
        { label: 'Keep parked', consequence: 'Nothing lands.' },
      ],
    },
    {
      by: 'token:orchestrator',
      key: 'land:x',
      landing: { key: 'x', base: 'main', change, quoted },
    }
  );
  await h.settle();
  return approval;
};

/** What the owner got about an approval in private.
 * @param {Awaited<ReturnType<typeof createHarness>>} h - Chats
 * @param {string} ref - The approval
 * @returns {string[]}
 */
const announced = (h, ref) =>
  h
    .sent()
    .flatMap(message =>
      message.type === 'dm' &&
      message.to === PHONES.alice &&
      message.text.includes(ref)
        ? [message.text]
        : []
    );

for (const kind of ['approval', 'review-cap', 'decision']) {
  it(`keeps the reference and title of owner decisions private (${kind})`, async () => {
    await using h = await createHarness({
      channels: [
        {
          id: 'wa',
          platform: 'whatsapp',
          group: GROUP,
          groupMessages: ['approvals'],
        },
      ],
    });
    const title = 'Private release choice';
    const approval =
      kind === 'decision'
        ? h.services.approvals.createDecision(
            {
              title,
              context: 'Details from the work item.',
              options: [
                { label: 'Release', consequence: 'Return the go-ahead.' },
                { label: 'Defer', consequence: 'Wait.' },
              ],
            },
            { by: 'token:orchestrator' }
          )
        : h.services.approvals.create(
            {
              kind,
              summary: title,
              detail: {},
              requestedBy: 'review-autopilot',
            },
            { system: true }
          );
    const pending = await approval;
    await h.settle();
    assert.equal(announced(h, pending.ref).length, 1);
    h.clock.advance(pending.expiresAt - h.clock.now() + 1);
    await h.services.approvals.expireDue();
    const expired = await h.services.approvals.get(pending.id);
    assert.equal(expired.state, 'expired');
    await h.settle();
    const group = h.sent().filter(message => message.type === 'group');
    assert.ok(group.every(message => !message.text.includes(pending.ref)));
    assert.ok(group.every(message => !message.text.includes(title)));
  });
}

for (const reminder of [false, true]) {
  const stage = reminder ? 'enabled reminder' : 'first notice';
  it(`preserves the reference and link after title redaction in the ${stage}`, async t => {
    const h = await createHarness({
      messaging: { notifications: { reminderMinutes: 60 } },
    });
    t.after(() => h.stop());
    await h.services.settings.update('instance', { publicUrl: DASHBOARD });
    const { ref } = await fileDecision(h, 'Switch from Basic plan to Pro?');
    await h.settle();
    if (reminder) {
      h.clock.advance(60 * MINUTE_MS);
      await h.services.approvals.expireDue();
      await h.settle();
    }

    const notices = announced(h, ref);
    assert.equal(notices.length, reminder ? 2 : 1);
    const text = notices.at(-1) ?? '';
    assert.match(text, /Decision (?:requested|overdue): Title withheld/);
    assert.ok(text.includes(`\`${ref}\``), text);
    assert.ok(text.includes(`${DASHBOARD}/approvals/${ref}`), text);
    assert.doesNotMatch(text, /Basic|redacted/);
  });
}

for (const [title, shown] of [
  ['🚀 Release the update?', 'Release the update?'],
  ['🚀', 'Untitled decision'],
]) {
  for (const frequency of ['immediate', '30m']) {
    it(`formats ${title} in first notices and reminders (${frequency})`, async t => {
      const h = await createHarness({
        messaging: {
          notifications: {
            defaults: { approvals: frequency },
            reminderMinutes: frequency === '30m' ? 30 : 60,
          },
        },
      });
      t.after(() => h.stop());
      await h.services.settings.update('instance', { publicUrl: DASHBOARD });
      const { ref } = await fileDecision(h, title);
      await h.settle();
      const delay = frequency === '30m' ? 30 : 0;
      if (delay) {
        h.clock.advance(delay * MINUTE_MS);
        await h.hub.drainOutbox();
      }
      assert.equal(announced(h, ref).length, 1);

      h.clock.advance((60 - delay) * MINUTE_MS);
      await h.services.approvals.expireDue();
      await h.settle();
      if (delay) {
        h.clock.advance(delay * MINUTE_MS);
        await h.hub.drainOutbox();
      }

      const notices = announced(h, ref);
      assert.equal(notices.length, 2);
      const expected = shown === 'Untitled decision' ? shown : `\`${shown}\``;
      for (const [index, stage] of ['requested', 'overdue'].entries()) {
        const text = notices[index];
        assert.ok(
          text.includes(`Decision ${stage}: ${expected} (\`${ref}\`)`),
          text
        );
        assert.ok(text.includes(`${DASHBOARD}/approvals/${ref}`), text);
        assert.ok(
          text
            .split('\n')
            .some(line => line.startsWith('To do: open Approvals')),
          text
        );
      }
    });
  }

  for (const detail of ['orchestrator.decision', 'Decision overdue']) {
    it(`formats ${title} in a subscribed Telegram inbox digest (${detail})`, async t => {
      const h = await createHarness({
        channels: [
          { id: 'tg', platform: 'telegram', secrets: { botToken: '123:abc' } },
        ],
      });
      t.after(() => h.stop());
      const { services, clock, hub } = h;
      const { id } = await services.people.get('Alice');
      await linkChat(h, id, 'tg', { from: '456', chatId: '456' });
      await fileDecision(h, title);
      await h.settle();
      h.sent('tg').length = 0;
      await services.kv.set('notification-delivery', `person:${id}`, {
        action: 'delivery',
        kinds: ['approval'],
        channels: ['telegram'],
        start: 0,
        end: 0,
      });
      if (detail === 'Decision overdue') {
        clock.advance(60 * MINUTE_MS);
      }
      await deliverInbox({
        services,
        clock,
        hub,
        log: createLogger({ level: 'silent' }),
      });

      const [message, ...rest] = h.sent('tg');
      assert.deepEqual(rest, []);
      assert.equal(message?.type, 'dm');
      const expected =
        shown === 'Untitled decision' ? shown : `<code>${shown}</code>`;
      assert.ok(
        message.text.includes(` · ${expected} · ${detail}`),
        message.text
      );
    });
  }
}

for (const frequency of ['30m', 'immediate']) {
  const quiet = frequency === 'immediate';
  const timing = quiet ? 'end of quiet hours' : '30m interval';
  it(`keeps decision details private in the digest at the ${timing}`, async t => {
    const h = await createHarness({
      channels: [
        { id: 'wa', platform: 'whatsapp', group: GROUP },
        {
          id: 'public',
          platform: 'whatsapp',
          group: GROUP,
          groupMessages: ['approvals'],
        },
      ],
      messaging: {
        notifications: {
          defaults: { approvals: frequency },
          ...(quiet && { quietStart: '00:00', quietEnd: '00:30' }),
        },
      },
    });
    t.after(() => h.stop());
    await h.services.settings.update('instance', { publicUrl: DASHBOARD });
    const titles = quiet
      ? ['Release this week?', 'Update the guide?']
      : ['Release this week?'];
    const decisions = [];
    for (const title of titles) {
      const approval = await fileDecision(h, title);
      decisions.push(approval);
    }
    await h.settle();
    assert.deepEqual(h.sent('wa'), []);
    assert.deepEqual(h.sent('public'), []);
    h.clock.advance(30 * MINUTE_MS);
    await h.hub.drainOutbox();

    const privateText = h
      .sent('wa')
      .flatMap(message =>
        message.type === 'dm' && message.to === PHONES.alice
          ? [message.text]
          : []
      );
    assert.equal(privateText.length, 1);
    assert.deepEqual(h.sent('public'), []);
    assert.match(privateText[0], /Digest/);
    for (const [index, { ref }] of decisions.entries()) {
      const title = titles[index];
      assert.ok(privateText[0].includes(title), privateText[0]);
      assert.ok(
        privateText[0].includes(`${DASHBOARD}/approvals/${ref}`),
        privateText[0]
      );
    }
    assert.doesNotMatch(
      privateText[0],
      /\b(?:yes|no|dismiss)\b|quote this message|react to/i
    );
  });
}

it('delivers the first decision privately and in the bell without reminders by default', async () => {
  const h = await createHarness();
  try {
    await h.services.settings.update('instance', {
      publicUrl: 'https://hive.example',
    });
    const approval = await h.services.approvals.createDecision(
      {
        title: 'Release the update\nthis week?',
        context: 'Details from the work item.',
        options: [
          { label: 'Release', consequence: 'Return the go-ahead.' },
          { label: 'Defer', consequence: 'Wait.' },
        ],
        expires_in: (5 * HOUR_MS) / 1000,
        default: 'Defer',
      },
      { by: 'token:orchestrator' }
    );
    await h.settle();
    // Chat group membership cannot establish approval rights: a decision
    // reaches approvers privately and never names itself in a group.
    assert.ok(
      h
        .sent()
        .every(
          message =>
            message.type !== 'group' ||
            (!message.text.includes(approval.ref) &&
              !message.text.includes('Release the update'))
        )
    );
    const first = h
      .sent()
      .find(
        message => message.type === 'dm' && message.text.includes(approval.ref)
      );
    assert.equal(first?.type, 'dm');
    assert.equal(first.to, PHONES.alice);
    assert.match(
      first.text,
      /Decision requested: .*Release the update this week\?/
    );
    assert.ok(
      first.text.includes(`https://hive.example/approvals/${approval.ref}`)
    );
    const alice = await h.services.people.get('Alice');
    const page = await notifications(
      h.services,
      {
        projectIds: null,
        owner: alice.id,
        admin: true,
        recipientId: alice.id,
      },
      h.clock.now(),
      { limit: 100, cursor: 0 }
    );
    assert.ok(page.items.some(item => item.ref === approval.ref));
    h.clock.advance(4 * HOUR_MS);
    await h.services.approvals.expireDue();
    await h.settle();
    assert.deepEqual(announced(h, approval.ref), [first.text]);
    assert.equal(
      h.eventsOf('approval.requested').filter(event => event.data.reminder)
        .length,
      0
    );
    h.clock.advance(3600_000);
    await h.services.approvals.expireDue();
    const expired = await h.services.approvals.get(approval.ref);
    assert.equal(expired.state, 'expired');
    assert.equal(expired.detail.choice, 'Defer');
    assert.ok(
      h
        .sent()
        .every(message => message.type !== 'dm' || message.to !== PHONES.bob)
    );
  } finally {
    await h.stop();
  }
});

for (const queue of ['current outbox', 'legacy outbox']) {
  it(`keeps decisions private with group approvals enabled (${queue}, reminder at 120 minutes, expiry at 180 minutes)`, async t => {
    const h = await createHarness({
      messaging: { notifications: { reminderMinutes: 120 } },
      channels: [
        {
          id: 'wa',
          platform: 'whatsapp',
          group: GROUP,
          groupMessages: ['approvals'],
        },
      ],
    });
    t.after(() => h.stop());
    const { approvals, kv } = h.services;
    const approval = await approvals.createDecision(
      {
        title: 'Private release choice',
        context: 'Decide before the release window closes.',
        options: [
          { label: 'Release', consequence: 'Proceed.' },
          { label: 'Defer', consequence: 'Wait.' },
        ],
        expires_in: 180 * 60,
      },
      { by: 'token:orchestrator' }
    );
    await h.settle();
    assert.match(announced(h, approval.ref)[0], /Decision requested/);

    h.clock.advance(HOUR_MS);
    await approvals.expireDue();
    await h.settle();
    assert.equal(announced(h, approval.ref).length, 1);
    const keys = await kv.keys(OUTBOX_NAMESPACE);
    assert.equal(keys.length, 1);
    const [key] = keys;
    const entry = await kv.get(OUTBOX_NAMESPACE, key);
    assert.equal(entry.message.approvalId, approval.id);
    assert.equal(entry.schedule.reminder, true);
    if (queue === 'legacy outbox') {
      await kv.set(
        OUTBOX_NAMESPACE,
        key,
        { ...entry, groupText: `Review approval \`${approval.ref}\`.` },
        { encrypt: true }
      );
    }

    h.clock.advance(HOUR_MS);
    await approvals.expireDue();
    await h.settle();
    const messages = announced(h, approval.ref);
    assert.equal(messages.length, 2);
    assert.match(messages[1], /Decision overdue/);
    assert.deepEqual(
      h.sent().map(({ type }) => type),
      ['dm', 'dm']
    );
  });
}

it('sends each approver one message per decision reminder when enabled', async () => {
  const h = await createHarness({
    messaging: { notifications: { reminderMinutes: 240 } },
  });
  try {
    await h.services.approvals.createDecision(
      {
        title: 'Release choice',
        context: 'Details from the work item.',
        options: [
          { label: 'Release', consequence: 'Return the go-ahead.' },
          { label: 'Defer', consequence: 'Wait.' },
        ],
      },
      { by: 'token:orchestrator' }
    );
    await h.settle();
    const overdue = () =>
      h
        .sent()
        .filter(
          message =>
            message.type === 'dm' &&
            message.to === PHONES.alice &&
            message.text.includes('Decision overdue')
        );
    h.clock.advance(HOUR_MS);
    await h.services.approvals.expireDue();
    await h.settle();
    assert.equal(overdue().length, 0);
    h.clock.advance(3 * HOUR_MS);
    await h.services.approvals.expireDue();
    await h.settle();
    assert.equal(overdue().length, 1);
    h.clock.advance(4 * HOUR_MS);
    await h.services.approvals.expireDue();
    await h.settle();
    assert.equal(overdue().length, 1);
  } finally {
    await h.stop();
  }
});

for (const [expires, withdrawAt, delivered] of /** @type {const} */ ([
  [270, null, 1],
  [180, null, 0],
  [270, 180, 0],
])) {
  it(`rechecks the one-hour reminder at minute 240 (expires at ${expires}, withdrawal ${withdrawAt ?? 'none'})`, async t => {
    const h = await createHarness({
      messaging: { notifications: { reminderMinutes: 240 } },
    });
    t.after(() => h.stop());
    const { approvals } = h.services;
    const approval = await approvals.createDecision(
      {
        title: 'Release choice',
        context: 'Decide before the release window closes.',
        options: [
          { label: 'Release', consequence: 'Proceed.' },
          { label: 'Defer', consequence: 'Wait.' },
        ],
        expires_in: expires * 60,
      },
      { by: 'token:orchestrator' }
    );
    await h.settle();
    assert.equal(announced(h, approval.ref).length, 1);
    const overdue = () =>
      announced(h, approval.ref).filter(text =>
        text.includes('Decision overdue')
      );
    h.clock.advance(HOUR_MS);
    await approvals.expireDue();
    await h.settle();
    assert.equal(overdue().length, 0);
    const queued = await h.services.kv.keys(OUTBOX_NAMESPACE);
    assert.equal(queued.length, 1);
    const reminder = await h.services.kv.get(OUTBOX_NAMESPACE, queued[0]);
    assert.equal(reminder.schedule.reminder, true);
    assert.equal(reminder.message.approvalId, approval.id);
    let previous = 60;
    for (const minute of [180, 239, 240, 269, 270]) {
      h.clock.advance((minute - previous) * MINUTE_MS);
      if (minute === withdrawAt) {
        await approvals.cancel(approval.id, { by: 'token:orchestrator' });
      }
      await approvals.expireDue();
      await h.settle();
      assert.equal(overdue().length, minute < 240 ? 0 : delivered);
      previous = minute;
    }
    const remaining = await h.services.kv.get(OUTBOX_NAMESPACE, queued[0]);
    assert.equal(remaining, undefined);
    const final = await approvals.get(approval.id);
    assert.equal(final.state, withdrawAt === null ? 'expired' : 'cancelled');
  });
}

/** @type {[string, LandingChange | null, string][]} */
const announcements = [
  ['a public host', { host: 'GitHub', url: PAGE }, OPEN],
  [
    'an own host',
    {
      host: 'git.example.test:8443',
      url: `https://git.example.test:8443/_acme_/__web__/compare/${range}`,
    },
    'Open Approvals to see the change on its Git host.',
  ],
  ['no host', null, 'Open Approvals to see how to check the change.'],
];

for (const [platform, id] of /** @type {const} */ ([
  ['whatsapp', PHONES.alice],
  ['telegram', '111222333'],
  ['discord', '123456789012345678'],
  ['slack', 'U0123ABCD'],
])) {
  for (const [host, change, line] of announcements) {
    it(`sends no address of a landing on ${host} to ${platform}`, async () => {
      const h = await createHarness({
        messaging: { notifications: { reminderMinutes: 60 } },
        channels: [
          {
            id: 'wa',
            platform,
            group: GROUP,
            ...(platform !== 'whatsapp' && {
              secrets: { botToken: '123:abc', appToken: 'xapp-fake' },
            }),
          },
        ],
      });
      try {
        if (platform !== 'whatsapp') {
          await h.services.people.link('Alice', platform, id);
        }
        // Text that others send stays theirs and changes nothing below.
        await enqueueNotification(h.services, {
          kind: 'info',
          text: FAKE,
          to: ['Alice'],
          dm: true,
        });
        await h.settle();
        const others = h.sent().length;
        assert.equal(others, 1);
        const { ref } = await fileLanding(h, change);
        h.clock.advance(4 * HOUR_MS);
        await h.services.approvals.expireDue();
        await h.settle();
        const texts = h
          .sent()
          .slice(others)
          .map(message => ('text' in message ? message.text : ''));
        const [notice, reminder] = texts.filter(text => text.includes(ref));
        assert.match(notice, /Decision requested/);
        assert.match(reminder, /Decision overdue/);
        for (const text of [notice, reminder]) {
          assert.match(text, /Land reviewed work on web\/main/);
          assert.ok(text.split('\n').includes(line), text);
        }
        for (const text of texts) {
          assert.doesNotMatch(text, /http|compare|github\.com|example/);
        }
      } finally {
        await h.stop();
      }
    });
  }
}

it('links only the dashboard when the instance has an address', async () => {
  const h = await createHarness();
  try {
    await h.services.settings.update('instance', {
      publicUrl: 'https://hive.example',
    });
    const { ref } = await fileLanding(h, { host: 'GitHub', url: PAGE });
    const [text] = announced(h, ref);
    assert.deepEqual(text.match(/https?:\S+/g), [
      `https://hive.example/approvals/${ref}`,
    ]);
    assert.ok(text.split('\n').includes(OPEN), text);
  } finally {
    await h.stop();
  }
});

it('keeps the line about a landing apart from other lines of a digest', async () => {
  const h = await createHarness();
  try {
    await fileLanding(h, { host: 'GitHub', url: PAGE });
    const alice = await h.services.people.get('Alice');
    const { items } = await inboxOf(h.services, alice, h.clock.now());
    const landing = items.find(item => item.kind === 'approval');
    assert.ok(landing);
    const digest = digestLine(landing);
    const [title, ...rest] = digest.split('\n');
    assert.match(title, /Land reviewed work on web\/main/);
    assert.deepEqual(rest, [OPEN]);
    for (const platform of /** @type {PlatformName[]} */ ([
      'telegram',
      'discord',
      'web',
    ])) {
      const text = formatMessage(platform, {
        kind: 'info',
        at: 0,
        issueBase: 'https://github.com/acme/web/issues/',
        text: digest,
      });
      assert.ok(text.split('\n').includes(OPEN), text);
      assert.doesNotMatch(text, /http|compare/);
    }
    for (const separator of ['\n', '\u0085', '\u001C', '\u2028']) {
      const imitation = digestLine({
        ...landing,
        title: `Fix it${separator}${FAKE}`,
        change: undefined,
      });
      assert.ok(imitation.includes(`Fix it ${FAKE}`), imitation);
    }
  } finally {
    await h.stop();
  }
});

it('sends no text of the orchestrator about a landing to a chat app', async () => {
  const h = await createHarness();
  try {
    const { ref } = await fileLanding(
      h,
      { host: 'GitHub', url: PAGE },
      { title: `[Land it](https://evil.example/x) evil.example`, quoted: true }
    );
    const [text] = announced(h, ref);
    assert.ok(text.split('\n').includes(OPEN), text);
    assert.match(text, /Whether to land the reviewed changes/);
    assert.doesNotMatch(text, /evil|Land it/);
    const alice = await h.services.people.get('Alice');
    const { items } = await inboxOf(h.services, alice, h.clock.now());
    const landing = items.find(item => item.kind === 'approval');
    assert.ok(landing);
    const digest = digestLine(landing);
    assert.doesNotMatch(digest, /evil|Land it/);
    assert.match(digest, /Its text from the orchestrator is in Approvals/);
    assert.deepEqual(digest.split('\n').slice(1), [OPEN]);
  } finally {
    await h.stop();
  }
});
