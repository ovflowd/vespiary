import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { gather } from '#test/gather.mjs';
import { overlap } from '#test/overlap.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

/** @import { TestServices } from '#test/types.d.ts' */

const GITHUB = { node: 'n_ci', kind: 'github', instances: 1 };
const GITHUB_OPTIONS = { scope: 'org:acme' };
const NAME = { name: 'bot', userName: 'Bot', userEmail: 'bot@example.org' };

/** What each table names that is gone; pools keep it in their options. */
const DANGLING = [
  ['git_mappings', 'project_id', 'projects'],
  ['git_mappings', 'account_id', 'git_accounts'],
  ['git_mappings', 'profile_id', 'git_profiles'],
  ['git_profiles', 'account_id', 'git_accounts'],
  ['projects', 'remote_id', 'file_remotes'],
]
  .map(
    ([table, column, target]) =>
      `SELECT '${table}.${column}' AS what FROM ${table} WHERE ${column} IS NOT NULL
       AND ${column} NOT IN (SELECT id FROM ${target})`
  )
  .join(' UNION ALL ');

/**
 * @typedef {object} Case
 * @property {string} what - What is removed, and what takes it
 * @property {() => Promise<unknown>} remove - Removes it
 * @property {() => Promise<unknown>} use - Takes it
 * @property {boolean} [along] - Its removal takes what uses it along, instead
 * of being refused
 */

for (const driver of DRIVERS) {
  describe(`what is removed while something takes it (${driver})`, () => {
    /** @type {TestServices} */
    let t;
    /** @type {string} */
    let account;

    beforeEach(async () => {
      t = await createTestServices({ driver });
      const { git, nodes } = t.services;
      await nodes.register({
        id: 'n_ci',
        name: 'ci',
        role: 'member',
        version: '1',
      });
      const added = await git.createAccount({
        label: 'work',
        host: 'github.com',
        hostType: 'github',
        method: 'token',
        secret: 'test',
      });
      account = added.id;
    });
    afterEach(() => t.cleanup());

    const removeAccount = () => t.services.git.removeAccount(account);

    /** @type {Record<string, () => Promise<Omit<Case, 'what'>>>} */
    const cases = {
      'an account and the mapping of a project': async () => {
        const { id } = await createProject(t.services);
        return {
          remove: removeAccount,
          use: () => t.services.git.setMapping(id, { accountId: 'work' }),
        };
      },
      'a project and its mapping': async () => {
        const { git, projects } = t.services;
        const { id } = await createProject(t.services);
        return {
          remove: () => projects.remove(id),
          use: () => git.setMapping(id, { tools: true }),
          along: true,
        };
      },
      'an account and a new profile': async () => ({
        remove: removeAccount,
        use: () =>
          t.services.git.createProfile({ ...NAME, accountId: account }),
      }),
      'an account and a changed profile': async () => {
        const { git } = t.services;
        const { id } = await git.createProfile(NAME);
        return {
          remove: removeAccount,
          use: () => git.updateProfile(id, { accountId: account }),
        };
      },
      'an account and a new runner pool': async () => ({
        remove: removeAccount,
        use: () =>
          t.services.runners.addPool({
            ...GITHUB,
            options: { ...GITHUB_OPTIONS, account },
          }),
      }),
      'an account and a changed runner pool': async () => {
        const { runners } = t.services;
        const { id } = await runners.addPool({
          ...GITHUB,
          options: GITHUB_OPTIONS,
        });
        return {
          remove: removeAccount,
          use: () => runners.updatePool(id, { options: { account } }),
        };
      },
      'a profile and the mapping of a project': async () => {
        const { git } = t.services;
        const { id } = await createProject(t.services);
        const profile = await git.createProfile(NAME);
        return {
          remove: () => git.removeProfile(profile.id),
          use: () => git.setMapping(id, { profileId: profile.id }),
        };
      },
      'a file remote and a new project': async () => {
        const { fileRemotes, projects } = t.services;
        await fileRemotes.create({
          name: 'nas',
          kind: 'sftp',
          host: 'files.example',
          user: 'deploy',
          password: 'pw',
        });
        return {
          remove: () => fileRemotes.remove('nas'),
          use: () =>
            projects.create({
              name: 'site',
              sourceKind: 'sftp',
              remote: 'nas',
              source: 'www',
            }),
        };
      },
    };

    /** @returns {Promise<unknown[]>} What names something that is gone */
    const dangling = async () => {
      const rows = await t.store.all(DANGLING);
      const pools = await t.services.runners.listPools();
      const accounts = await t.services.git.listAccounts();
      const known = accounts.map(({ id }) => id);

      return [
        ...rows,
        ...pools.filter(
          ({ options }) =>
            options.account && !known.some(id => id === options.account)
        ),
      ];
    };

    for (const [what, prepare] of Object.entries(cases)) {
      it(`lets one of the two win: ${what}`, async context => {
        const { remove, use, along } = await prepare();
        // Each has read what it reads before its transaction.
        gather(context, t.store, 'tx');
        const outcomes = await Promise.allSettled([remove(), use()]);
        context.mock.restoreAll();
        const left = await dangling();

        assert.deepEqual(left, []);
        const refused = outcomes.filter(({ status }) => status === 'rejected');
        assert.ok(refused.length === 1 || (along && refused.length === 0));
      });

      for (const order of ['remove', 'use']) {
        it(
          `makes the second one wait: ${what} (${order} first)`,
          { skip: driver !== 'postgres' },
          async () => {
            const { remove, use, along } = await prepare();
            const [first, second] =
              order === 'remove' ? [remove, use] : [use, remove];
            const { reason } = await overlap(t, first, second);
            const left = await dangling();

            assert.deepEqual(left, []);
            const kept = along ? undefined : 'E_CONFLICT';
            assert.equal(
              reason?.code,
              order === 'remove' ? 'E_NOT_FOUND' : kept
            );
          }
        );
      }
    }

    it('keeps a runner pool that is started just before its removal', async context => {
      const { runners } = t.services;
      const { id } = await runners.addPool({
        ...GITHUB,
        options: GITHUB_OPTIONS,
      });
      const { tx } = t.store;
      let asked = false;
      context.mock.method(
        t.store,
        'tx',
        async (/** @type {Parameters<typeof tx>} */ ...args) => {
          if (!asked) {
            asked = true;
            await runners.setDesired(id, { desired: 'running' });
          }

          return tx(...args);
        }
      );

      await assert.rejects(runners.removePool(id), { code: 'E_CONFLICT' });
      const pool = await runners.getPool(id);
      assert.equal(pool.desired, 'running');
    });

    it('gives a cancelled worker no new sub-job', async context => {
      const { jobs, queue } = t.services;
      const { id: project } = await createProject(t.services);
      const worker = await queue.enqueue(
        { project, title: 'Build', prompt: 'Develop' },
        { by: 'owner' }
      );
      const by = { by: `job:${worker.id}`, worker: worker.id };
      const spawn = () =>
        queue.enqueue(
          { project, title: 'Part', prompt: 'Test', parent: worker.id },
          by
        );
      await assert.rejects(spawn(), { code: 'E_FORBIDDEN' });

      const lease = await queue.lease({ nodeId: 'n_ci' });
      assert.ok(lease);
      await queue.markRunning(worker.id, lease.leaseToken);
      const first = await spawn();
      gather(context, t.store, 'tx');
      const [cancelled] = await Promise.allSettled([
        queue.cancel(worker.id, { by: 'owner', cascade: true }),
        spawn(),
      ]);
      context.mock.restoreAll();
      const { state } = await jobs.get(first.id);
      const queued = await jobs.list({ state: 'queued' });

      assert.equal(cancelled.status, 'fulfilled');
      assert.equal(state, 'cancelled');
      assert.deepEqual(queued, []);
    });
  });
}
