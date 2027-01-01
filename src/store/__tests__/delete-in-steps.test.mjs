import assert from 'node:assert/strict';
import { it } from 'node:test';

import { deleteInSteps } from '#store/sql.mjs';
import { createTestStore, DRIVERS } from '#test/stores.mjs';

for (const driver of DRIVERS) {
  it(`deletes a backlog a step at a time (${driver})`, async () => {
    await using t = await createTestStore(driver);
    const { store } = t;
    await store.exec('CREATE TABLE old (id INTEGER PRIMARY KEY, at INTEGER)');
    for (let id = 1; id <= 12; id++) {
      await store.run('INSERT INTO old (id, at) VALUES (?, ?)', [id, id]);
    }
    let statements = 0;
    const counted = /** @type {any} */ ({
      run: (/** @type {string} */ sql, /** @type {number[]} */ params) => {
        statements += 1;
        return store.run(sql, params);
      },
    });

    const deleted = await deleteInSteps(counted, 'old', ['at <= ?', 11], 5);

    assert.equal(deleted, 11);
    assert.equal(statements, 3);
    const left = await store.all('SELECT id FROM old');
    assert.deepEqual(
      left.map(row => row.id),
      [12]
    );
  });
}
