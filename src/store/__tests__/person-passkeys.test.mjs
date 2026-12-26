import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createTestStore, DRIVERS } from '#test/stores.mjs';

import { migrate } from '../migrate.mjs';
import { nameFromLabel } from '../migrations/009_person_passkeys.mjs';
import { MIGRATIONS } from '../migrations/index.mjs';

const ID = '009_person_passkeys';
const BEFORE = MIGRATIONS.filter(migration => migration.id !== ID);

/** @import { Row, RunResult } from '../types.d.ts' */
/** @import { TestStore } from '#test/types.d.ts' */

/**
 * @param {TestStore['store']} store
 * @param {string} id
 * @param {string} label
 * @param {number} createdAt
 * @returns {Promise<RunResult>}
 */
const addPasskey = (store, id, label, createdAt) =>
  store.run(
    'INSERT INTO webauthn_credentials (id, user_label, public_key, transports, created_at) VALUES (?, ?, ?, ?, ?)',
    [id, label, Buffer.from([1]), '[]', createdAt]
  );

/**
 * @param {TestStore['store']} store
 * @param {{ id: string, name: string, roles: string[], createdAt: number }} person
 * @returns {Promise<RunResult>}
 */
const addPerson = (store, person) =>
  store.run(
    'INSERT INTO people (id, name, roles, identities, created_at) VALUES (?, ?, ?, ?, ?)',
    [
      person.id,
      person.name,
      JSON.stringify(person.roles),
      '{}',
      person.createdAt,
    ]
  );

/**
 * @param {TestStore['store']} store
 * @returns {Promise<Row[]>}
 */
const owners = async store => {
  const rows = await store.all('SELECT * FROM people ORDER BY created_at');

  return rows.filter(row =>
    (typeof row.roles === 'string'
      ? JSON.parse(row.roles)
      : row.roles
    ).includes('owner')
  );
};

describe('a passkey name as a person name', () => {
  it('keeps what a name may hold and falls back to Owner', () => {
    assert.equal(
      nameFromLabel("Claudio's MacBook (Touch ID)"),
      "Claudio's MacBook Touch ID"
    );
    assert.equal(nameFromLabel('  -- phone'), 'phone');
    assert.equal(nameFromLabel('🔑'), 'Owner');
    assert.equal(nameFromLabel(undefined), 'Owner');
    assert.equal(nameFromLabel('x'.repeat(80)).length, 64);
  });

  it('never cuts a character in half', () => {
    const name = nameFromLabel(`a${'𝐀'.repeat(40)}`);
    assert.equal(name, `a${'𝐀'.repeat(31)}`);
    assert.equal(name.isWellFormed(), true);
  });
});

for (const driver of DRIVERS) {
  describe(`passkeys come to belong to people (${driver})`, () => {
    /** @type {TestStore} */
    let t;
    beforeEach(async () => {
      t = await createTestStore(driver, { migrate: false });
      await migrate(t.store, { migrations: BEFORE });
    });
    afterEach(() => t.cleanup());

    it('gives every passkey, session and open invite to the first owner', async () => {
      await addPerson(t.store, {
        id: 'pe_member',
        name: 'Bob',
        roles: ['member'],
        createdAt: 1,
      });
      await addPerson(t.store, {
        id: 'pe_owner',
        name: 'Claudio',
        roles: ['approver', 'owner'],
        createdAt: 2,
      });
      await addPerson(t.store, {
        id: 'pe_late',
        name: 'Ana',
        roles: ['owner'],
        createdAt: 3,
      });
      await addPasskey(t.store, 'cred-1', 'laptop', 10);
      await addPasskey(t.store, 'cred-2', 'phone', 11);
      await t.store.run(
        'INSERT INTO web_sessions (id_hash, credential_id, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?)',
        ['hash', 'cred-2', 1, Date.now() + 60_000, 1]
      );
      await t.store.run(
        'INSERT INTO registration_invites (code_hash, label, expires_at) VALUES (?, ?, ?)',
        ['code', 'tablet', Date.now() + 60_000]
      );

      const applied = await migrate(t.store);
      assert.deepEqual(applied, [ID]);

      const passkeys = await t.store.all(
        'SELECT id, person_id FROM webauthn_credentials ORDER BY id'
      );
      assert.deepEqual(
        passkeys.map(row => [row.id, row.person_id]),
        [
          ['cred-1', 'pe_owner'],
          ['cred-2', 'pe_owner'],
        ]
      );
      const invite = await t.store.get(
        'SELECT person_id FROM registration_invites'
      );
      assert.equal(invite?.person_id, 'pe_owner');
      const sessions = await t.store.all('SELECT * FROM web_sessions');
      assert.equal(sessions.length, 1);
      const people = await t.store.all('SELECT id FROM people');
      assert.equal(people.length, 3);
    });

    it('adds an owner named after the first passkey when nobody is one', async () => {
      await addPerson(t.store, {
        id: 'pe_member',
        name: 'MacBook',
        roles: ['member'],
        createdAt: 1,
      });
      await addPasskey(t.store, 'cred-2', 'phone', 20);
      await addPasskey(t.store, 'cred-1', 'macbook (Touch ID)', 10);

      await migrate(t.store);

      const [owner, ...others] = await owners(t.store);
      assert.equal(others.length, 0);
      assert.equal(owner?.name, 'macbook Touch ID');
      assert.match(String(owner?.id), /^pe_/);
      const passkeys = await t.store.all(
        'SELECT person_id FROM webauthn_credentials'
      );
      assert.deepEqual(
        passkeys.map(row => row.person_id),
        [owner?.id, owner?.id]
      );
    });

    it('picks a name nobody has, as a name or an alias', async () => {
      await addPerson(t.store, {
        id: 'pe_member',
        name: 'Laptop',
        roles: ['member'],
        createdAt: 1,
      });
      await t.store.run('UPDATE people SET aliases = ? WHERE id = ?', [
        JSON.stringify(['laptop 2']),
        'pe_member',
      ]);
      await addPasskey(t.store, 'cred-1', 'laptop', 10);

      await migrate(t.store);

      const [owner] = await owners(t.store);
      assert.equal(owner?.name, 'laptop 3');
    });

    it('cuts a long name for its number without leaving two spaces', async () => {
      const long = `${'a'.repeat(61)} bb`;
      await addPerson(t.store, {
        id: 'pe_member',
        name: long,
        roles: ['member'],
        createdAt: 1,
      });
      await addPasskey(t.store, 'cred-1', long, 10);

      await migrate(t.store);

      const [owner] = await owners(t.store);
      assert.equal(owner?.name, `${'a'.repeat(61)} 2`);
    });

    it('leaves passkeys an older member stores later without a person, and gives its invites the owner', async () => {
      await addPasskey(t.store, 'cred-1', 'laptop', 10);
      await migrate(t.store);
      const [owner] = await owners(t.store);
      // A member still on the version before 009 stores these, without a
      // person, while this one already runs it: the passkey may be that of
      // someone an owner invited, whatever their roles.
      await addPasskey(t.store, 'cred-2', 'phone', Date.now() + 60_000);
      await t.store.run(
        'INSERT INTO registration_invites (code_hash, label, expires_at) VALUES (?, ?, ?)',
        ['code', 'tablet', Date.now() + 60_000]
      );

      const applied = await migrate(t.store);

      assert.deepEqual(applied, []);
      const passkeys = await t.store.all(
        'SELECT id, person_id FROM webauthn_credentials ORDER BY id'
      );
      assert.deepEqual(
        passkeys.map(row => [row.id, row.person_id ?? null]),
        [
          ['cred-1', owner?.id],
          ['cred-2', null],
        ]
      );
      const invite = await t.store.get(
        'SELECT person_id FROM registration_invites'
      );
      assert.equal(invite?.person_id, owner?.id);
      const people = await t.store.all('SELECT id FROM people');
      assert.equal(people.length, 1, 'no second owner');
    });

    it('gives the owner a passkey stored while the migration ran, at the next start', async () => {
      await addPasskey(t.store, 'cred-1', 'laptop', 10);
      await migrate(t.store);
      const [owner] = await owners(t.store);
      const row = await t.store.get(
        'SELECT applied_at FROM schema_migrations WHERE id = ?',
        [ID]
      );
      // Written by an older member while the backfill ran, so it missed it.
      await addPasskey(t.store, 'cred-2', 'phone', Number(row?.applied_at));

      await migrate(t.store);

      const late = await t.store.get(
        'SELECT person_id FROM webauthn_credentials WHERE id = ?',
        ['cred-2']
      );
      assert.equal(late?.person_id, owner?.id);
    });

    it('gives an open invite an owner when no passkey exists yet', async () => {
      await t.store.run(
        'INSERT INTO registration_invites (code_hash, label, expires_at) VALUES (?, ?, ?)',
        ['code', 'Claudio', Date.now() + 60_000]
      );

      await migrate(t.store);

      const [owner] = await owners(t.store);
      assert.equal(owner?.name, 'Claudio');
      const invite = await t.store.get(
        'SELECT person_id FROM registration_invites'
      );
      assert.equal(invite?.person_id, owner?.id);
    });

    it('adds nobody when there is nothing to give', async () => {
      await migrate(t.store);

      const people = await t.store.all('SELECT id FROM people');
      assert.equal(people.length, 0);
    });

    it('removes passkeys, their sessions and invites with their person', async () => {
      await addPasskey(t.store, 'cred-1', 'laptop', 10);
      await migrate(t.store);
      const [owner] = await owners(t.store);
      await t.store.run(
        'INSERT INTO web_sessions (id_hash, credential_id, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?)',
        ['hash', 'cred-1', 1, Date.now() + 60_000, 1]
      );

      await t.store.run('DELETE FROM people WHERE id = ?', [owner?.id]);

      for (const table of ['webauthn_credentials', 'web_sessions']) {
        const row = await t.store.get(`SELECT COUNT(*) AS n FROM ${table}`);
        assert.equal(Number(row?.n), 0, table);
      }
    });
  });
}
