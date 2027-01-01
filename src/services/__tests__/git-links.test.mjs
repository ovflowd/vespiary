import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { apiIdentity } from '#git/hosts.mjs';
import { writerOfHostAccount } from '#services/git-links.mjs';
import { keepRights, readRights } from '#services/restore-access.mjs';
import { ownGitNotices } from '#src/githosts/notices.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

/** @import { TestServices } from '#test/types.d.ts' */

const OCTOCAT = {
  host: 'github.com',
  hostType: /** @type {const} */ ('github'),
  accountId: '583231',
  login: 'octocat',
  server: 'https://api.github.com',
};

/**
 * @param {TestServices} t - The services
 * @returns {Promise<{ alice: string, bob: string }>} Two people
 */
const two = async t => {
  const people = t.services.people;
  const alice = await people.create({ name: 'Alice', roles: ['owner'] });
  const bob = await people.create({ name: 'Bob', roles: ['owner'] });

  return { alice: alice.id, bob: bob.id };
};

for (const driver of DRIVERS) {
  describe(`linked git accounts (${driver})`, () => {
    it("go by the host's number, never by the login", async () => {
      await using t = await createTestServices({ driver });
      const git = t.services.git;
      const ids = await two(t);
      const alice = ids.alice;
      await git.of(alice).addGitLink(OCTOCAT);

      for (const [host, accountId, expected] of /** @type {const} */ ([
        ['github.com', '583231', alice],
        ['GitHub.com', 583231, alice],
        ['github.com', 'octocat', null],
        ['github.com', '1', null],
        ['gitlab.com', '583231', null],
      ])) {
        const person = await git.personOfHostAccount({ host, accountId });
        assert.equal(person, expected, `${host} ${accountId}`);
      }
    });

    it('count for a text only from the server that proved them', async () => {
      await using t = await createTestServices({ driver });
      const git = t.services.git;
      const ids = await two(t);
      const alice = ids.alice;
      await git.of(alice).addGitLink(OCTOCAT);
      /**
       * @param {string} server - The API that names the writer
       * @returns {Promise<string | null>} Who wrote it
       */
      const writer = async server => {
        const person = await writerOfHostAccount(
          /** @type {any} */ ({ store: t.store }),
          {
            host: OCTOCAT.host,
            endpoint: apiIdentity(server),
            accountId: OCTOCAT.accountId,
          }
        );

        return person;
      };

      const here = await writer(OCTOCAT.server);
      const there = await writer('https://elsewhere.example/api/v3');

      assert.deepEqual([here, there], [alice, null]);
    });

    it("are one person's under two host names with one API address", async () => {
      await using t = await createTestServices({ driver });
      const git = t.services.git;
      const { alice, bob } = await two(t);
      const server = 'https://git.example.com/api/v1';
      const forge = {
        ...OCTOCAT,
        hostType: /** @type {const} */ ('gitea'),
        server,
      };
      // The same address as another account may spell it.
      const spelled = 'https://GIT.example.com:443/api/v1';
      for (const [host, apiUrl] of [
        ['git.example.com', server],
        ['git.internal', server],
        ['git.lan', spelled],
      ]) {
        await git.createAccount({
          label: host,
          host,
          hostType: 'gitea',
          apiUrl,
          method: 'token',
          secret: 'shared',
        });
      }
      await git.of(alice).addGitLink({ ...forge, host: 'git.example.com' });
      const other = { ...forge, host: 'git.internal' };
      const third = { ...forge, host: 'git.lan', server: spelled };

      await assert.rejects(async () => git.of(bob).addGitLink(other), {
        code: 'E_CONFLICT',
      });
      await assert.rejects(async () => git.of(bob).addGitLink(third), {
        code: 'E_CONFLICT',
      });
      await git.of(alice).addGitLink(other);
      await git.of(bob).addGitLink({ ...other, accountId: '9' });
    });

    it('are told to their person for a week', async () => {
      await using t = await createTestServices({ driver });
      const git = t.services.git;
      const { alice, bob } = await two(t);
      const link = await git.of(alice).addGitLink(OCTOCAT);

      /**
       * @param {string} person - Whose bell
       * @param {number} days - Days after the link
       * @returns {Promise<any[]>} What it says
       */
      const told = async (person, days) => {
        /** @type {any[]} */
        const rows = [];
        const now = link.linkedAt + days * 24 * 60 * 60 * 1000;
        await ownGitNotices(t.services, person, now, rows);

        return rows;
      };
      const [notice, ...rest] = await told(alice, 6);
      const theirs = await told(bob, 0);
      const later = await told(alice, 8);

      assert.equal(notice.title, 'octocat on github.com is linked to you');
      assert.equal(notice.kind, 'security');
      assert.equal(notice.path, '/profile');
      assert.deepEqual([rest, theirs, later], [[], [], []]);
    });

    it('count only while their server is the one that answers', async () => {
      await using t = await createTestServices({ driver });
      const git = t.services.git;
      const ids = await two(t);
      const alice = ids.alice;
      const forge = { ...OCTOCAT, host: 'git.example.com', hostType: 'gitea' };
      await git.of(alice).addGitLink({
        ...forge,
        hostType: 'gitea',
        server: 'https://git.example.com/api/v1',
      });
      const unknown = await git.personOfHostAccount(forge);
      assert.equal(unknown, null);
      const listed = await git.gitLinksByPerson();
      assert.equal(listed.size, 0);

      await git.createAccount({
        label: 'forge',
        host: forge.host,
        hostType: 'gitea',
        method: 'token',
        secret: 'shared',
      });
      const pruned = await t.store.get('SELECT COUNT(*) AS n FROM git_links');
      assert.equal(Number(pruned?.n), 1);
      const found = await git.personOfHostAccount(forge);
      assert.equal(found, alice);

      // Another server of that name, as a cluster member of an older version
      // leaves it.
      await t.store.run('UPDATE git_accounts SET api_url = ?', [
        'https://elsewhere.example/api/v1',
      ]);
      const elsewhere = await git.personOfHostAccount(forge);
      assert.equal(elsewhere, null);
      const own = await git.of(alice).gitLinks();
      assert.deepEqual(own, []);
    });

    it("are one person's until removed", async () => {
      await using t = await createTestServices({ driver });
      const git = t.services.git;
      const { alice, bob } = await two(t);
      const link = await git.of(alice).addGitLink(OCTOCAT);

      await assert.rejects(async () => git.of(bob).addGitLink(OCTOCAT), {
        code: 'E_CONFLICT',
      });
      await assert.rejects(async () => git.of(bob).removeGitLink(link.id), {
        code: 'E_NOT_FOUND',
      });

      // Renamed at the host, and signed in again: the same link.
      const again = await git
        .of(alice)
        .addGitLink({ ...OCTOCAT, login: 'mona' });
      assert.equal(again.id, link.id);
      const own = await git.of(alice).gitLinks();
      assert.deepEqual(
        own.map(({ id, login }) => [id, login]),
        [[link.id, 'mona']]
      );

      // Whoever takes the old login has a number of their own.
      await git.of(bob).addGitLink({ ...OCTOCAT, accountId: '9' });
      const old = await git.personOfHostAccount(OCTOCAT);
      assert.equal(old, alice);

      await git.of(alice).removeGitLink(link.id);
      const gone = await git.personOfHostAccount(OCTOCAT);
      assert.equal(gone, null);
    });

    it('refuses what is no account number or host type', async () => {
      await using t = await createTestServices({ driver });
      const ids = await two(t);
      const alice = ids.alice;
      const mine = t.services.git.of(alice);

      for (const wrong of [
        { accountId: 'octocat' },
        { accountId: '0' },
        { hostType: 'generic' },
      ]) {
        await assert.rejects(
          async () =>
            mine.addGitLink(/** @type {any} */ ({ ...OCTOCAT, ...wrong })),
          { code: 'E_INVALID' }
        );
      }
    });

    it('go with their person', async () => {
      await using t = await createTestServices({ driver });
      const { git, people } = t.services;
      const { alice, bob } = await two(t);
      await git.of(alice).addGitLink(OCTOCAT);
      await git.of(bob).addGitLink({ ...OCTOCAT, accountId: '9' });

      await people.remove(alice);
      const gone = await git.personOfHostAccount(OCTOCAT);
      assert.equal(gone, null);

      // As a cluster member of an older version removes somebody.
      await t.store.run('DELETE FROM people WHERE id = ?', [bob]);
      const orphaned = await git.personOfHostAccount({
        ...OCTOCAT,
        accountId: '9',
      });
      assert.equal(orphaned, null);
      await git.forgetRemoved();
      const row = await t.store.get('SELECT COUNT(*) AS n FROM git_links');
      assert.equal(Number(row?.n), 0);
    });

    it('go when somebody else gives their person a passkey', async () => {
      await using t = await createTestServices({ driver });
      const { git, webSessions } = t.services;
      const { alice, bob } = await two(t);
      await git.of(alice).addGitLink(OCTOCAT);

      /**
       * @param {string} id - The passkey
       * @param {string} by - Who gives it
       * @returns {Promise<unknown>} Once it is on her page
       */
      const give = (id, by) =>
        webSessions.addPasskeyFor({
          credential: { id, userLabel: id, publicKey: new Uint8Array([1]) },
          person: alice,
          by,
        });

      await give('own', alice);
      const kept = await git.personOfHostAccount(OCTOCAT);
      assert.equal(kept, alice);

      await give('theirs', bob);
      const gone = await git.personOfHostAccount(OCTOCAT);
      assert.equal(gone, null);
      const lost = await git.disconnectedBy(alice);
      assert.equal(lost?.by, 'Bob');

      /** @returns {Promise<any[]>} What her bell says */
      const told = async () => {
        /** @type {any[]} */
        const rows = [];
        await ownGitNotices(t.services, alice, t.clock.now(), rows);

        return rows;
      };
      const [links] = await told();
      assert.equal(
        links.title,
        'Your linked accounts were removed from Vespiary'
      );
      assert.match(links.detail, /link them again on your Profile/);
      assert.doesNotMatch(links.detail, /connect the accounts/);
      assert.equal(links.path, '/profile');

      // Accounts go with a later one: both are told.
      await git.of(alice).addGitLink(OCTOCAT);
      await git.of(alice).createAccount({
        label: 'mine',
        host: 'github.com',
        hostType: 'github',
        method: 'token',
        secret: 'her-own',
      });
      await give('again', bob);
      const [both] = await told();
      assert.equal(
        both.title,
        'Your Git accounts and linked accounts were removed from Vespiary'
      );
      assert.match(
        both.detail,
        /connect the accounts again under Git, and link them again/
      );
      assert.equal(both.path, '/profile/git');
    });

    it('stay as they are over a restore', async () => {
      await using t = await createTestServices({ driver });
      const git = t.services.git;
      const { alice, bob } = await two(t);
      const kept = await git.of(bob).addGitLink({ ...OCTOCAT, accountId: '9' });
      const now = await readRights(t.store);
      // What the backup holds, removed since.
      await git.of(alice).addGitLink(OCTOCAT);
      await git.of(bob).removeGitLink(kept.id);

      await keepRights(t.store, now);

      const removed = await git.personOfHostAccount(OCTOCAT);
      assert.equal(removed, null);
      const held = await git.personOfHostAccount({
        ...OCTOCAT,
        accountId: '9',
      });
      assert.equal(held, bob);
    });
  });
}
