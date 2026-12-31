import assert from 'node:assert/strict';
import { it } from 'node:test';

import { holdAfter } from '#test/hold-after.mjs';
import { meet } from '#test/meet.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

/**
 * @param {any} git - The accounts of everybody, or of one person
 * @param {string} label - Its name
 * @returns {Promise<{ id: string }>} A new account
 */
const addAccount = (git, label) =>
  git.createAccount({
    label,
    host: 'github.com',
    hostType: 'github',
    method: 'token',
    secret: 'test',
  });

const TABLES = /** @type {const} */ (['git_accounts', 'git_profiles']);

for (const driver of DRIVERS) {
  it(`makes a new default while a person with two accounts is removed (${driver})`, async context => {
    await using t = await createTestServices({ driver });
    const { git, people } = t.services;
    const shared = await addAccount(git, 'shared');
    const ana = await people.create({ name: 'Ana', roles: ['member'] });
    const own = git.of(ana.id);
    const one = await addAccount(own, 'one');
    await addAccount(own, 'two');
    // Any write moves the first one behind the second one in the table.
    await t.store.run('UPDATE git_accounts SET label = label WHERE id = ?', [
      one.id,
    ]);
    const made = holdAfter(
      context,
      t.store,
      sql => sql.startsWith('SELECT id FROM git_accounts WHERE id'),
      () => git.updateAccount(shared.id, { isDefault: true })
    );
    await people.remove(ana.id);
    const { status } = await made;
    assert.equal(status, 'fulfilled');
  });

  for (const table of TABLES) {
    for (const how of ['added', 'changed']) {
      it(`keeps one default when two are ${how} at once (${driver}, ${table})`, async context => {
        await using t = await createTestServices({ driver });
        const { git } = t.services;
        /** @param {string} name @param {boolean} isDefault
         * @returns {Promise<{ id: string }>} */
        const add = (name, isDefault) =>
          table === 'git_accounts'
            ? git.createAccount({
                label: name,
                host: 'github.com',
                hostType: 'github',
                method: 'token',
                secret: 'test',
                isDefault,
              })
            : git.createProfile({
                name,
                userName: name,
                userEmail: `${name}@example.org`,
                isDefault,
              });
        /** @param {string} id
         * @returns {Promise<unknown>} */
        const makeDefault = id =>
          table === 'git_accounts'
            ? git.updateAccount(id, { isDefault: true })
            : git.updateProfile(id, { isDefault: true });

        let both;
        if (how === 'added') {
          both = ['one', 'two'].map(name => () => add(name, true));
        } else {
          const one = await add('one', false);
          const two = await add('two', false);
          both = [one, two].map(
            ({ id }) =>
              () =>
                makeDefault(id)
          );
        }
        const write = `${how === 'added' ? 'INSERT INTO' : 'UPDATE'} ${table}`;

        meet(context, t.store, [[write], [write]]);
        const ended = await Promise.allSettled(both.map(run => run()));
        const row = await t.store.get(
          `SELECT COUNT(*) AS n FROM ${table} WHERE is_default = 1`
        );

        // One that saw the other as it was before is refused, and can retry.
        const failed = ended.flatMap(one =>
          one.status === 'rejected' ? [one.reason.code] : []
        );
        assert.ok(
          failed.every(code => code === 'E_CONFLICT') && failed.length < 2,
          String(failed)
        );
        assert.equal(Number(row?.n), 1);
      });
    }
  }
}
