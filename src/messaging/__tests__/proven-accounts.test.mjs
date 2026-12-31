import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { inboxOf } from '#services/notifications.mjs';

import { tellNewAccounts } from '../identity-notices.mjs';
import { createHarness, PHONES } from './fixtures/harness.mjs';

/** @import { Harness } from './fixtures/harness.mjs' */

const TYPED = '4915100007777';
const UNPROVEN = /Not decided: this chat account is not proven/;
const channels = [
  { id: 'wa', platform: 'whatsapp' },
  {
    id: 'tg',
    platform: 'telegram',
    group: '-100123',
    secrets: { botToken: '123:abc' },
  },
];

/**
 * @param {Harness} h - The hub
 * @returns {Promise<{ approval: any, messageId: string }>} A pending approval
 * and the message that announced it to the typed account
 */
const announced = async h => {
  const approval = await h.services.approvals.create({
    kind: 'command',
    summary: 'git push origin main',
    requestedBy: 'orchestrator',
  });
  await h.settle();
  const sent = /** @type {any[]} */ (h.sent());
  const message = sent.find(
    item => item.to === TYPED && item.text.includes(approval.ref)
  );
  assert.ok(message, 'announced to the typed account');

  return { approval, messageId: message.messageId };
};

/**
 * @param {Harness} h - The hub
 * @param {string} ref - An approval
 * @returns {Promise<string>} Its state now
 */
const stateOf = async (h, ref) => {
  const approval = await h.services.approvals.get(ref);

  return approval.state;
};

/**
 * @param {Harness} h - The hub
 * @param {string} text - What the typed account writes
 * @returns {Promise<string>} What the bot answers it
 */
const write = async (h, text) => {
  h.sent().length = 0;
  await h.receive({ from: TYPED, chatKind: 'dm', chatId: TYPED, text });

  const sent = /** @type {any[]} */ (h.sent());

  return sent.map(item => item.text).join('\n');
};

/**
 * @param {Harness} h - The hub
 * @returns {Promise<any>} Somebody whose number was typed in
 */
const typedOwner = h =>
  h.services.people.create({
    name: 'Olga',
    roles: ['owner'],
    identities: { whatsapp: [TYPED] },
  });

/**
 * @param {Harness} h - The hub
 * @param {string} [id] - A channel
 * @returns {Promise<{ to: string | undefined, text: string }[]>} What was sent
 * of new accounts since the last look
 */
const news = async (h, id = 'wa') => {
  h.sent(id).length = 0;
  await tellNewAccounts(/** @type {any} */ (h));
  await h.hub.drainOutbox();

  const sent = /** @type {any[]} */ (h.sent(id));

  return sent
    .filter(item => item.text?.includes('was connected to you'))
    .map(({ to, text }) => ({ to, text }));
};

describe('A chat account nobody proved', () => {
  /** @type {Harness} */
  let h;

  before(async () => {
    h = await createHarness();
    await typedOwner(h);
  });

  after(() => h.stop());

  it('approves nothing, by a written yes or a thumbs up', async () => {
    const { approval, messageId } = await announced(h);

    const answer = await write(h, `yes ${approval.ref}`);
    assert.match(answer, UNPROVEN);
    assert.match(answer, /send `?\/link <code>`? from this account/);
    await h.react({
      from: TYPED,
      chatKind: 'dm',
      chatId: TYPED,
      messageId,
      emoji: '\u{1F44D}',
    });

    const state = await stateOf(h, approval.ref);
    assert.equal(state, 'pending');
  });

  it('can still say no', async () => {
    const { approval } = await announced(h);

    await write(h, `no ${approval.ref}`);

    const state = await stateOf(h, approval.ref);
    assert.equal(state, 'denied');
  });

  it('approves once it has sent its own link code', async () => {
    const { approval } = await announced(h);
    const olga = await h.services.people.get('Olga');
    const { code } = await h.services.people.createLinkCode(olga.id);

    await write(h, `/link ${code}`);
    await write(h, `yes ${approval.ref}`);

    const state = await stateOf(h, approval.ref);
    assert.equal(state, 'approved');
  });
});

describe('A chat account connected to somebody', () => {
  /** @type {Harness} */
  let h;
  /** @type {string} */
  let alice;

  before(async () => {
    h = await createHarness({ channels });
    const person = await h.services.people.get('Alice');
    alice = person.id;
    await news(h);
  });

  after(() => h.stop());

  it('is news on the chats they had, never on the new one', async () => {
    await h.services.people.link(alice, 'telegram', '555001234');
    h.sent('tg').length = 0;

    const told = await news(h);

    assert.equal(told.length, 1);
    assert.equal(told[0]?.to, PHONES.alice);
    assert.match(told[0]?.text ?? '', /Telegram account ending 1234/);
    assert.match(told[0]?.text ?? '', /unproven, so it cannot approve/);
    assert.doesNotMatch(told[0]?.text ?? '', /555001234/);
    assert.deepEqual(h.sent('tg'), []);
  });

  it('is told once', async () => {
    const told = await news(h);

    assert.deepEqual(told, []);
  });

  it('goes to the old number when a second one is added', async () => {
    await h.services.people.link(alice, 'whatsapp', '4915100009999');

    const told = await news(h);

    assert.deepEqual(
      told.map(({ to }) => to),
      [PHONES.alice]
    );
    assert.match(told[0]?.text ?? '', /WhatsApp account ending 9999/);
  });

  it('is in their dashboard notifications', async () => {
    const person = await h.services.people.get(alice);

    const { items } = await inboxOf(h.services, person, h.clock.now());

    assert.ok(
      items.some(
        ({ title }) =>
          title === 'A Telegram account ending 1234 was connected to you'
      )
    );
  });
});
