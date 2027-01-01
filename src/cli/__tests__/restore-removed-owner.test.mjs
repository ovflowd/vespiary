import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { backupWith, stoppedNode, within } from './fixtures/stopped-node.mjs';

/** @import { Store } from '#store/types.d.ts' */

/**
 * @param {Store} store - The database
 * @param {string} name - Of the person, an owner with one passkey
 * @returns {Promise<void>}
 */
const owner = async (store, name) => {
  await store.run(
    `INSERT INTO people (id, name, roles, identities, created_at)
     VALUES (?, ?, '["owner"]', '{}', 1)`,
    [`pe_${name}`, name]
  );
  await store.run(
    `INSERT INTO webauthn_credentials (id, user_label, public_key, created_at, person_id)
     VALUES (?, ?, x'01', 1, ?)`,
    [`pk_${name}`, name, `pe_${name}`]
  );
};

/** @type {Awaited<ReturnType<typeof createTestServices>>} */
let base;

describe('a restore on the server of a backup with nobody who is there now', () => {
  before(async () => {
    base = await createTestServices();
  });

  after(async () => {
    await base.cleanup();
  });

  it('keeps the owner in use, and gives a removed one nothing', async () => {
    await using node = await stoppedNode(base.store);
    const at = { driver: /** @type {const} */ ('sqlite'), path: node.database };
    await within(at, async store => {
      await owner(store, 'bob');
      // A job has run, so the installation is in use.
      await store.run(
        "INSERT INTO projects (id, name, source_kind, source, default_branch, created_at) VALUES ('pr_1', 'p', 'git', 'https://git.example/p.git', 'main', 1)"
      );
      await store.run(
        `INSERT INTO jobs (id, project_id, title, prompt, state, mode, created_at, updated_at, created_by, kind, provider, rank, max_attempts)
         VALUES ('1', 'pr_1', 't', 'p', 'succeeded', 'rw', 1, 1, 'x', 'agent', 'claude', 1, 3)`
      );
    });
    // From when the removed owner alone owned it.
    const file = await backupWith(node, async store => {
      await store.run('DELETE FROM webauthn_credentials');
      await store.run('DELETE FROM people');
      await owner(store, 'alice');
    });

    const done = await node.run(['restore', file, '--yes']);

    assert.equal(done.code, 0, done.stderr);
    const { people, passkeys } = await within(at, async store => {
      const rows = await store.all('SELECT id, roles FROM people ORDER BY id');
      const keys = await store.all(
        'SELECT person_id FROM webauthn_credentials'
      );

      return { people: rows, passkeys: keys };
    });
    assert.deepEqual(
      people.map(row => [row.id, row.roles]),
      [
        ['pe_alice', '[]'],
        ['pe_bob', '["owner"]'],
      ]
    );
    assert.deepEqual(
      passkeys.map(row => row.person_id),
      ['pe_bob']
    );
  });
});
