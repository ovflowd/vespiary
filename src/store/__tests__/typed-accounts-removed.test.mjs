import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { createEventBus } from '#core/events.mjs';
import { createLogger } from '#core/logger.mjs';
import { createPaths } from '#core/paths.mjs';
import { createSecrets } from '#core/secrets.mjs';
import { createServices } from '#services/index.mjs';
import { inboxOf } from '#services/notifications.mjs';
import { migrate } from '#store/migrate.mjs';
import { MIGRATIONS } from '#store/migrations/index.mjs';
import { createManualClock } from '#test/clock.mjs';
import { TEST_KEY, TEST_NODE_ID } from '#test/constants.mjs';
import { createTestStore, DRIVERS } from '#test/stores.mjs';

/** @import { Services } from '#services/types.d.ts' */
/** @import { Store } from '#store/types.d.ts' */

const OWN = '4915100000001';
const TYPED = '4915100000002';
const CODE = 'OWNERSOL';

/**
 * @param {Store} store - A store on the release before
 * @param {string} table - A table
 * @param {Record<string, any>} row - Its columns
 * @returns {Promise<unknown>} The insert
 */
const insert = (store, table, row) =>
  store.run(
    `INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?')})`,
    Object.values(row)
  );

/**
 * @param {Store} store - The store
 * @param {string} key - A kv namespace
 * @returns {Promise<string[]>} Its keys
 */
const keys = async (store, key) => {
  const rows = await store.all(
    'SELECT key FROM kv WHERE namespace = ? ORDER BY key',
    [key]
  );

  return rows.map(row => String(row.key));
};

/**
 * Somebody with a passkey whose own number is proven by the log and whose
 * other one, and a Telegram id, an owner typed in, with what a release before
 * keeps of both.
 *
 * @param {Store} store - A store on the release before
 * @returns {Promise<void>}
 */
const seedOld = async store => {
  const person = { roles: '["owner"]', prefer_dm: 0, created_at: 1 };

  await insert(store, 'people', {
    ...person,
    id: 'pe_mo',
    name: 'Mo',
    identities: JSON.stringify({ whatsapp: [TYPED, OWN], telegram: ['77'] }),
  });
  await insert(store, 'people', {
    ...person,
    id: 'pe_kim',
    name: 'Kim',
    identities: JSON.stringify({ telegram: ['88'] }),
  });
  await insert(store, 'webauthn_credentials', {
    id: 'cred1',
    user_label: 'laptop',
    person_id: 'pe_mo',
    public_key: Buffer.from([1]),
    counter: 0,
    transports: '[]',
    created_at: 1,
  });
  await insert(store, 'link_codes', {
    code: CODE,
    person_id: 'pe_mo',
    expires_at: 1e13,
  });

  for (const [action, data, at] of /** @type {const} */ ([
    ['person.link-code', {}, 10],
    ['person.link', { channelId: 'wa', platformId: OWN }, 20],
  ])) {
    await insert(store, 'audit', {
      id: `au_${at}`,
      at,
      actor: 'Mo',
      actor_person_id: 'pe_mo',
      via: action === 'person.link' ? 'whatsapp' : 'web',
      action,
      target: 'pe_mo',
      data: JSON.stringify(data),
    });
  }

  for (const [id, sender] of [
    ['rq_typed', TYPED],
    ['rq_own', OWN],
  ]) {
    await insert(store, 'requests', {
      id,
      title: 'WhatsApp DM from Mo',
      text: 'hello',
      source: 'chat',
      channel_id: 'wa',
      chat_kind: 'dm',
      chat_id: sender,
      person_id: 'pe_mo',
      from_label: 'Mo',
      status: 'open',
      priority: 100,
      created_at: 1,
      updated_at: 1,
    });
    await insert(store, 'replies', {
      id: `re_${id}`,
      request_id: id,
      text: 'a secret',
      by: 'orchestrator',
      at: 1,
    });
    await insert(store, 'kv', {
      namespace: 'messaging-request-message',
      key: id,
      value: JSON.stringify({ channelId: 'wa', platformId: sender }),
      updated_at: 1,
    });
  }

  for (const [namespace, key] of [
    ['private-chat', 'pe_mo:telegram:77'],
    ['messaging-dm-last', 'wa:pe_mo'],
  ]) {
    await insert(store, 'kv', {
      namespace,
      key,
      value: '{}',
      updated_at: 1,
    });
  }
};

for (const driver of DRIVERS) {
  describe(`The upgrade that ends typed chat accounts (${driver})`, () => {
    const resources = new AsyncDisposableStack();
    const clock = createManualClock();
    /** @type {Store} */
    let store;
    /** @type {Services} */
    let services;

    before(async () => {
      const made = await createTestStore(driver, { migrate: false });
      const t = resources.use(made);
      store = t.store;
      const index = MIGRATIONS.findIndex(m => m.id === '113_identity_proofs');
      await migrate(store, { migrations: MIGRATIONS.slice(0, index) });
      await seedOld(store);
      await migrate(store);
      clock.set(Date.now());
      services = createServices({
        store,
        clock,
        events: createEventBus(),
        log: createLogger({ level: 'silent' }),
        // Nothing here writes a file.
        paths: createPaths(join(tmpdir(), 'unused-home')),
        secrets: createSecrets(TEST_KEY),
        nodeId: TEST_NODE_ID,
      });
    });

    after(() => resources.disposeAsync());

    it('ends every link code made before it', async () => {
      const left = await store.all('SELECT code FROM link_codes');
      const person = await services.people.redeemLinkCode(
        CODE,
        'telegram',
        '666'
      );

      assert.deepEqual([left, person], [[], null]);
    });

    it('keeps what its person proved and removes the rest', async () => {
      const mo = await services.people.get('Mo');
      const kim = await services.people.get('Kim');

      assert.deepEqual(mo.identities, { whatsapp: [OWN] });
      assert.deepEqual(mo.provenIdentities, [`whatsapp:${OWN}`]);
      assert.deepEqual(kim.identities, {});
    });

    it('leaves nothing that addresses a removed account', async () => {
      const requests = await store.all(
        'SELECT id, status, chat_id FROM requests ORDER BY id'
      );
      const waiting = await store.all(
        'SELECT request_id FROM replies WHERE delivered_at IS NULL'
      );
      const origins = await keys(store, 'messaging-request-message');
      const private_ = await keys(store, 'private-chat');
      const last = await keys(store, 'messaging-dm-last');

      assert.deepEqual(
        requests.map(row => [row.id, row.status, row.chat_id]),
        [
          ['rq_own', 'open', OWN],
          ['rq_typed', 'closed', null],
        ]
      );
      assert.deepEqual(
        waiting.map(row => row.request_id),
        ['rq_own']
      );
      assert.deepEqual([origins, private_, last], [['rq_own'], [], []]);
    });

    it('says what was removed and how to link again', async () => {
      const mo = await services.people.get('Mo');

      const { items } = await inboxOf(services, mo, clock.now());

      const own = items.filter(item => item.title.endsWith('was removed'));
      assert.deepEqual(own.map(item => item.title).toSorted(), [
        'Your Telegram account ending 77 was removed',
        'Your WhatsApp account ending 0002 was removed',
      ]);
      assert.match(
        own[0]?.detail ?? '',
        /notices and approvals there have stopped.*send \/link <code>/
      );
      const owners = items.find(item => /upgrade removed/.test(item.title));
      assert.match(owners?.title ?? '', /of 2 people/);
      assert.match(owners?.detail ?? '', /Affected: Kim, Mo/);
    });
  });
}
