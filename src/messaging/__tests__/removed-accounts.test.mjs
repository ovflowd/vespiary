import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { SERVER } from '#services/private-chats.mjs';

import { deliverDue } from '../identity-notices.mjs';
import { enqueueInternal } from '../outbox.mjs';
import { createHarness, PHONES } from './fixtures/harness.mjs';

/** @import { Harness } from './fixtures/harness.mjs' */

const TYPED = '4915100007777';
const OWNERS = '4915100008888';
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
 * @param {string} id - A channel
 * @returns {{ to: string, text: string }[]} What went out on it
 */
const out = (h, id) => /** @type {any[]} */ (h.sent(id));

/**
 * @param {Harness} h - The hub
 * @param {string} id - A person
 * @param {[string, string]} account - Platform and id
 * @param {string} [by] - Who makes the code
 * @returns {Promise<unknown>} The account linked by a code
 */
const linked = async (h, id, [platform, account], by) => {
  const { code } = await h.services.people.createLinkCode(id, { by });

  return h.services.people.redeemLinkCode(
    code,
    /** @type {any} */ (platform),
    account
  );
};

/**
 * Kim cannot sign in yet and holds a number typed on the server, one linked
 * with an owner's code, and a Telegram id linked with a code made there.
 *
 * @param {Harness} h - The hub
 * @returns {Promise<string>} Kim's id
 */
const newcomer = async h => {
  const { id } = await h.services.people.create({
    name: 'Kim',
    roles: ['approver'],
    identities: { whatsapp: [TYPED] },
  });
  const alice = await h.services.people.get('Alice');
  await linked(h, id, ['whatsapp', OWNERS], alice.id);
  await linked(h, id, ['telegram', '5550001'], SERVER);

  return id;
};

/**
 * @param {Harness} h - The hub
 * @param {string} personId - Who gets one
 * @param {string} [credential] - Its id
 * @returns {Promise<unknown>} A passkey
 */
const passkey = (h, personId, credential = 'kimcred') =>
  h.services.webSessions.addCredential({
    id: credential,
    userLabel: 'kim',
    personId,
    publicKey: new Uint8Array([1]),
    counter: 0,
    transports: [],
  });

describe("At a person's first passkey", () => {
  /** @type {Harness} */
  let h;
  /** @type {string} */
  let kim;

  before(async () => {
    h = await createHarness({ channels });
    kim = await newcomer(h);
    await enqueueInternal(
      h.services,
      {
        kind: 'info',
        text: 'PRIVATE-NOTICE',
        recipientIds: [kim],
        channel: 'wa',
        dm: true,
      },
      h.clock.now()
    );
    await passkey(h, kim);
  });

  after(() => h.stop());

  it('removes what somebody else linked, and keeps a code from the server', async () => {
    const person = await h.services.people.get(kim);

    assert.deepEqual(person.identities, { telegram: ['5550001'] });
    assert.deepEqual(person.provenIdentities, ['telegram:5550001']);
  });

  it('tells them on the account they keep, and in their notifications', async () => {
    await deliverDue(/** @type {any} */ (h));
    await h.hub.drainOutbox();
    await h.settle();

    const told = out(h, 'tg').filter(item => /was removed/.test(item.text));
    assert.equal(told.length, 1);
    assert.equal(told[0]?.to, '5550001');
    assert.match(
      told[0]?.text ?? '',
      /WhatsApp account ending 7777 was removed: somebody else linked it/
    );
    assert.match(told[0]?.text ?? '', /WhatsApp account ending 8888/);
    assert.match(told[0]?.text ?? '', /send \/link &lt;code&gt;/);
  });

  it('sends nothing queued or new to a removed number', () => {
    const numbers = new Set(out(h, 'wa').map(item => item.to));

    assert.ok(!numbers.has(TYPED) && !numbers.has(OWNERS));
  });

  it('tells it once', async () => {
    h.sent('tg').length = 0;

    await deliverDue(/** @type {any} */ (h));
    await h.hub.drainOutbox();

    const told = out(h, 'tg').filter(item => /was removed/.test(item.text));
    assert.deepEqual(told, []);
  });

  it('leaves the accounts alone at the next passkey, and the last one gone', async () => {
    await linked(h, kim, ['whatsapp', PHONES.stranger], kim);
    await passkey(h, kim, 'second');
    await h.services.webSessions.removeCredential('kimcred');
    await h.services.webSessions.removeCredential('second');
    await passkey(h, kim, 'third');

    const person = await h.services.people.get(kim);
    assert.deepEqual(person.identities, {
      telegram: ['5550001'],
      whatsapp: [PHONES.stranger],
    });
  });

  it('counts a passkey moved to them', async () => {
    const { id } = await h.services.people.create({
      name: 'Lee',
      identities: { whatsapp: [TYPED] },
    });
    await passkey(h, kim, 'moved');

    await h.services.webSessions.updateCredential('moved', { personId: id });

    const lee = await h.services.people.get(id);
    assert.deepEqual(lee.identities, {});
  });
});

describe('Somebody who can sign in', () => {
  /** @type {Harness} */
  let h;
  /** @type {string} */
  let alice;

  before(async () => {
    h = await createHarness({ channels });
    const person = await h.services.people.get('Alice');
    alice = person.id;
    await passkey(h, alice, 'alicecred');
  });

  after(() => h.stop());

  it('has no chat account written down for them, whoever asks', async () => {
    const typed = { whatsapp: [PHONES.alice, TYPED] };

    await assert.rejects(
      h.services.people.link(alice, 'whatsapp', TYPED),
      /only they link their chat accounts/
    );
    await assert.rejects(
      h.services.people.update(alice, { identities: typed }),
      /only they link their chat accounts/
    );
    const person = await h.services.people.get(alice);
    assert.deepEqual(person.identities, { whatsapp: [PHONES.alice] });
  });
});

describe('A replaced list of accounts', () => {
  /** @type {Harness} */
  let h;

  before(async () => {
    h = await createHarness({ channels });
    await deliverDue(/** @type {any} */ (h));
  });

  after(() => h.stop());

  it('keeps the one they had first, and tells them there', async () => {
    const alice = await h.services.people.get('Alice');

    const after_ = await h.services.people.update(alice.id, {
      identities: { whatsapp: [TYPED, PHONES.alice] },
    });
    await deliverDue(/** @type {any} */ (h));
    await h.hub.drainOutbox();

    assert.deepEqual(after_.identities.whatsapp, [PHONES.alice, TYPED]);
    const told = out(h, 'wa').filter(item => /was connected/.test(item.text));
    assert.deepEqual(
      told.map(item => item.to),
      [PHONES.alice]
    );
  });
});
