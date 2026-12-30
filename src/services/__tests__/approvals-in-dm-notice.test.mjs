import assert from 'node:assert/strict';
import { it } from 'node:test';

import { DAY_MS } from '#core/constants.mjs';
import { migrate } from '#store/migrate.mjs';
import * as approvalNotice from '#store/migrations/079_approvals_in_dm_notice.mjs';
import { MIGRATIONS } from '#store/migrations/index.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { inboxOf, notifications } from '../notifications.mjs';

/** @import { Migration, StoreDriver } from '#store/types.d.ts' */
/** @import { Person, Services } from '../types.d.ts' */
/** @import { TestServices } from '../../__tests__/fixtures/types.js' */

const TITLE = 'Approvals can now be answered in private messages';
const telegram = { id: 'telegram', platform: 'telegram' };
const off = { channels: [telegram], approvals: { inDm: false } };
const on = { channels: [telegram], approvals: { inDm: true } };
// Everything but the change itself: the services of this version need the
// tables of the migrations after it.
const before = MIGRATIONS.filter(({ id }) => !id.startsWith('079'));

/** @type {Migration} What 0.3.0-rc.5 ran, which noted nothing. */
const rc5 = {
  id: '079_approvals_in_dm',
  sqlite: '',
  postgres: '',
  backfill: async db => {
    const row = await db.get(
      "SELECT value FROM settings WHERE key = 'messaging'"
    );
    const value =
      typeof row?.value === 'string' ? JSON.parse(row.value) : row?.value;
    if (value?.approvals.inDm === false) {
      value.approvals.inDm = true;
      await db.run(
        "UPDATE settings SET value = ?, version = version + 1 WHERE key = 'messaging'",
        [JSON.stringify(value)]
      );
    }
  },
};

/**
 * An install from before the change, with chat settings saved by its service.
 * @param {StoreDriver} driver - Which store
 * @param {Record<string, unknown> | null} messaging - Chat settings, if saved
 * @returns {Promise<TestServices>}
 */
const older = async (driver, messaging) => {
  const t = await createTestServices({ driver, migrate: false });
  await migrate(t.store, { migrations: before });
  t.clock.set(Date.now());
  if (messaging) {
    await t.services.settings.update('messaging', messaging);
  }
  return t;
};

/**
 * Upgrades and starts again, as a daemon with an empty cache.
 * @param {Awaited<ReturnType<typeof older>>} t - The install
 * @param {Migration[]} [migrations] - Another release's
 */
const upgrade = async (t, migrations) => {
  await migrate(t.store, { migrations });
  t.services.settings.invalidate();
};

/**
 * @param {Services} services - One node's services
 * @param {Person} person - Who opens their inbox
 * @param {number} now - When
 * @returns {ReturnType<typeof inboxOf> extends Promise<infer I> ? I extends {
 * items: infer R } ? Promise<R> : never : never}
 */
const told = async (services, person, now) => {
  const { items } = await inboxOf(services, person, now);
  return items.filter(row => row.title === TITLE);
};

/**
 * @param {Services} services - Live services
 * @param {Person} person - Whose inbox changes
 * @param {number} now - When
 * @returns {ReturnType<typeof notifications>}
 */
const readAll = (services, person, now) =>
  notifications(
    services,
    {
      person,
      recipientId: person.id,
      owner: `person:${person.id}`,
      projectIds: null,
      admin: true,
    },
    now,
    { cursor: 0, limit: 100, change: { action: 'readAll' } }
  );

for (const driver of DRIVERS) {
  it(`tells every owner once that approvals in private messages were turned on (${driver})`, async () => {
    await using t = await older(driver, off);
    const { services: s, clock } = t;
    const owner = await s.people.create({ name: 'Olga', roles: ['owner'] });
    const second = await s.people.create({
      name: 'Omar',
      roles: ['owner'],
      permissions: { actions: ['ask'], projects: [], chats: ['group'] },
    });
    const approver = await s.people.create({
      name: 'Axel',
      roles: ['approver'],
    });
    await upgrade(t);

    const [notice, ...more] = await told(s, owner, clock.now());
    assert.deepEqual(more, []);
    assert.equal(notice?.path, '/settings/messaging/approvals');
    assert.equal(notice.severity, 'info');
    assert.equal(notice.actionable, true);
    assert.match(notice.detail, /^Since 0\.3\.0 for people who may approve/);
    assert.match(notice.detail, /from their own linked chat account\.$/);
    const others = await told(s, second, clock.now());
    assert.equal(others.length, 1);
    const none = await told(s, approver, clock.now());
    assert.deepEqual(none, []);

    await readAll(s, owner, clock.now());
    await upgrade(t);
    const [read, ...repeated] = await told(s, owner, clock.advance(DAY_MS));
    assert.equal(read?.key, notice.key);
    assert.equal(read.read, true);
    assert.deepEqual(repeated, []);
    const [unread] = await told(s, second, clock.now());
    assert.equal(unread?.read, false);

    const gone = await told(s, second, clock.advance(30 * DAY_MS));
    assert.deepEqual(gone, []);
  });

  for (const [name, messaging] of /** @type {const} */ ([
    ['a fresh install', null],
    ['an install where it was on', on],
    ['an install without a chat platform', { approvals: off.approvals }],
    [
      'an install whose chat platform is off',
      { ...off, channels: [{ ...telegram, enabled: false }] },
    ],
    [
      'an install without private messages',
      { ...off, channels: [{ ...telegram, dm: false }] },
    ],
  ])) {
    it(`says nothing about approvals in private messages on ${name} (${driver})`, async () => {
      await using t = await older(driver, messaging);
      const { services: s, clock } = t;
      const owner = await s.people.create({ name: 'Olga', roles: ['owner'] });
      await upgrade(t);
      await s.settings.update('messaging', { channels: [telegram] });
      const { approvals } = await s.settings.get('messaging');
      assert.equal(approvals.inDm, true);
      const notices = await told(s, owner, clock.now());
      assert.deepEqual(notices, []);
    });
  }

  it(`stays quiet about approvals in private messages once they were turned off (${driver})`, async () => {
    await using t = await older(driver, off);
    const { services: s, clock } = t;
    const owner = await s.people.create({ name: 'Olga', roles: ['owner'] });
    const second = await s.people.create({ name: 'Omar', roles: ['owner'] });
    await upgrade(t);
    const seen = await told(s, owner, clock.now());
    assert.equal(seen.length, 1);

    await s.settings.update('messaging', off);
    for (const person of [owner, second]) {
      const notices = await told(s, person, clock.now());
      assert.deepEqual(notices, []);
    }
    await s.settings.update('messaging', on);
    for (const person of [owner, second]) {
      const notices = await told(s, person, clock.now());
      assert.deepEqual(notices, []);
    }
  });

  it(`finds out what 0.3.0-rc.5 changed for approvals in private messages (${driver})`, async () => {
    for (const { messaging, saved, notices, inDm } of [
      { messaging: off, saved: null, notices: 1, inDm: true },
      {
        messaging: off,
        saved: { progress: { level: 'quiet' } },
        notices: 1,
        inDm: true,
      },
      { messaging: off, saved: off, notices: 0, inDm: false },
      { messaging: on, saved: null, notices: 0, inDm: true },
      { messaging: on, saved: off, notices: 0, inDm: false },
      { messaging: null, saved: on, notices: 0, inDm: true },
    ]) {
      await using t = await older(driver, messaging);
      const { services: s, clock } = t;
      const owner = await s.people.create({ name: 'Olga', roles: ['owner'] });
      await upgrade(t, [...before, rc5]);
      if (saved) {
        await s.settings.update('messaging', saved);
      }
      await upgrade(t);
      const { approvals } = await s.settings.get('messaging');
      assert.equal(approvals.inDm, inDm);
      const found = await told(s, owner, clock.now());
      assert.equal(found.length, notices, JSON.stringify([messaging, saved]));
    }
  });

  it(`says nothing about 0.3.0-rc.5 when its log no longer reaches back (${driver})`, async () => {
    await using t = await older(driver, off);
    const { services: s, clock } = t;
    const owner = await s.people.create({ name: 'Olga', roles: ['owner'] });
    await upgrade(t, [...before, rc5]);
    await s.eventsLog.prune(clock.now() + 1);
    await s.settings.update('messaging', { progress: { level: 'quiet' } });
    await upgrade(t);
    const notices = await told(s, owner, clock.now());
    assert.deepEqual(notices, []);
  });

  it(`keeps the change and its notice together when an upgrade stops half way (${driver})`, async () => {
    await using t = await older(driver, off);
    const { services: s, clock } = t;
    await assert.rejects(
      migrate(t.store, {
        migrations: [
          ...before,
          {
            ...approvalNotice,
            backfill: async (db, context) => {
              await approvalNotice.backfill(db, context);
              throw new Error('stopped');
            },
          },
        ],
      }),
      /stopped/
    );
    s.settings.invalidate();
    const { approvals } = await s.settings.get('messaging');
    assert.equal(approvals.inDm, false);

    // Nobody owned the install yet when it was upgraded.
    await Promise.all([migrate(t.store), migrate(t.store)]);
    s.settings.invalidate();
    const owner = await s.people.create({ name: 'Olga', roles: ['owner'] });
    const notices = await told(s, owner, clock.now());
    assert.equal(notices.length, 1);
  });
}
