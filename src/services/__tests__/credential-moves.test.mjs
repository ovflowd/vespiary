import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';
import { waitUntil } from '#test/wait.mjs';

/** @import { TestServices } from '#test/types.d.ts' */

/**
 * Runs `move` in a transaction that commits only once `repeat`, started from
 * outside it, waits for it: on PostgreSQL `repeat` has then read what it reads
 * without a lock, so it still sees the old address.
 *
 * @param {TestServices} t - The services
 * @param {() => Promise<unknown>} move - The first request
 * @param {() => Promise<unknown>} repeat - The one that overlaps it
 * @returns {Promise<any>} How `repeat` settled
 */
const overlap = async ({ services, store }, move, repeat) => {
  const moved = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  const moving = services.kv.transaction(async () => {
    await move();
    let session;
    if (store.driver === 'postgres') {
      session = await store.get('SELECT pg_backend_pid() AS pid');
    }
    moved.resolve(session);
    await waiting.promise;
  });
  const session = await moved.promise;
  const repeating = Promise.allSettled([services.kv.transaction(repeat)]);
  if (session) {
    await waitUntil(
      () =>
        store.get(
          'SELECT pid FROM pg_stat_activity WHERE ? = ANY(pg_blocking_pids(pid))',
          [session.pid]
        ),
      { what: 'the second request to wait for the first' }
    );
  }
  waiting.resolve(undefined);
  await moving;
  const [outcome] = await repeating;
  return outcome;
};

for (const driver of DRIVERS) {
  it(`${driver} keeps a new token from an old API URL written at the same time`, async () => {
    await using t = await createTestServices({ driver });
    const { git, secrets } = t.services;
    const oldUrl = 'https://old.example/api/v4';
    const newUrl = 'https://new.example/api/v4';
    const { id, secretRef } = await git.createAccount({
      label: 'lab',
      host: 'gitlab.example.com',
      hostType: 'gitlab',
      apiUrl: oldUrl,
      method: 'token',
      secret: 'glpat-old',
    });
    const outcome = await overlap(
      t,
      () => git.updateAccount(id, { apiUrl: newUrl, secret: 'glpat-new' }),
      () => git.updateAccount(id, { apiUrl: oldUrl, label: 'renamed' })
    );
    const account = await git.getAccount(id);
    const secret = await secrets.resolve(secretRef);
    assert.deepEqual([account.apiUrl, secret], [newUrl, 'glpat-new']);
    assert.match(String(outcome.reason?.code), /^E_(CONFLICT|INVALID)$/);
    assert.equal(account.label, 'lab');
  });

  it(`${driver} keeps a new password from an old server written at the same time`, async () => {
    await using t = await createTestServices({ driver });
    const { fileRemotes } = t.services;
    const { id } = await fileRemotes.create({
      name: 'nas',
      kind: 'smb',
      host: 'old.example',
      user: 'me',
      share: 'docs',
      password: 'old',
    });
    const outcome = await overlap(
      t,
      () => fileRemotes.update(id, { host: 'new.example', password: 'new' }),
      () => fileRemotes.update(id, { host: 'old.example', user: 'other' })
    );
    const remote = await fileRemotes.get(id);
    const credentials = await fileRemotes.revealCredentials(id);
    assert.deepEqual(
      [remote.host, credentials.password],
      ['new.example', 'new']
    );
    assert.match(String(outcome.reason?.code), /^E_(CONFLICT|INVALID)$/);
    assert.equal(remote.user, 'me');
  });
}
