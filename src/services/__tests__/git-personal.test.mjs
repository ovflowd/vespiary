import assert from 'node:assert/strict';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { exportSeed } from '#cli/settings-export.mjs';
import { sweepCliLogins } from '#git/cli-login.mjs';
import { refreshCliAccounts } from '#git/cli-tokens.mjs';
import { doctorChecks } from '#git/doctor.mjs';
import { buildGrant, resolveProject } from '#git/grant.mjs';
import { gitIntegrations } from '#integrations/kinds/git.mjs';
import { fleetTools } from '#mcp/tools/fleet.mjs';
import { withAccount } from '#runners/github/credential.mjs';
import { inboxOf } from '#services/notifications.mjs';
import { pushDefault } from '#services/push-default.mjs';
import { accountRepos, gitSources } from '#sources/account-repos.mjs';
import { repoBranches } from '#sources/repo-branches.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { gitBeforePersonal } from './fixtures/git-before-personal.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { WebAuthnCredential } from '../types.d.ts' */
/** @import { Person, Project } from '../models.d.ts' */
/** @import { GitGone } from '../git-personal.mjs' */
/** @import { GitAccountRecord, GitProfileRecord } from '../../git/types.d.ts' */

const HOST = 'github.com';

/**
 * Two people, one of them with an account and a name of her own, and a
 * project on the same host that no account of Vespiary's serves.
 *
 * @param {TestServices} t - The services
 * @returns {Promise<{ alice: Person; bob: Person; mine: ReturnType<TestServices['services']['git']['of']>; account: GitAccountRecord; name: GitProfileRecord; project: Project; }>} Both people, the account, names and project.
 */
const withAlice = async t => {
  const { git, people, projects } = t.services;
  const alice = await people.create({ name: 'Alice', roles: ['member'] });
  const bob = await people.create({ name: 'Bob', roles: ['owner'] });
  const mine = git.of(alice.id);
  const account = await mine.createAccount({
    label: 'work',
    host: HOST,
    hostType: 'github',
    method: 'token',
    secret: 'gh-alice-token',
  });
  await mine.recordAccountCheck(account.id, {
    check: { status: 'ok', at: t.clock.now(), detail: 'ok', login: 'alice' },
    emails: ['Alice@example.org', '34+alice@users.noreply.github.com'],
  });
  const name = await mine.addName({
    name: 'Alice',
    email: 'alice@example.org',
    account: account.id,
  });
  const project = await projects.create({
    name: 'web',
    sourceKind: 'git',
    source: 'https://github.com/acme/web.git',
  });

  return { alice, bob, mine, account, name, project };
};

/**
 * Connects an account whose host confirmed some addresses.
 *
 * @param {TestServices} t - The services
 * @param {string} person - Whose
 * @param {{ host: string, hostType: any, label?: string, emails?: string[] }} input
 * - Where
 * @returns {Promise<GitAccountRecord>} The connected account.
 */
const connect = async (t, person, { host, hostType, label = host, emails }) => {
  const mine = t.services.git.of(person);
  const account = await mine.createAccount({
    label,
    host,
    hostType,
    method: 'token',
    secret: `token-${host}`,
  });
  await mine.recordAccountCheck(account.id, {
    check: { status: 'ok', at: 1, detail: 'ok' },
    emails,
  });

  return account;
};

for (const driver of DRIVERS) {
  describe(`people's own git accounts (${driver})`, () => {
    it('are seen by nobody who does not name their person', async () => {
      await using t = await createTestServices({ driver });
      const { services } = t;
      const { git } = services;
      const { bob, mine, account, name, project } = await withAlice(t);
      const host = {
        fetch: async () => {
          throw new Error('no host is asked');
        },
        now: () => t.clock.now(),
      };
      const log = { warn() {} };

      const lists = await Promise.all([
        git.listAccounts(),
        git.listProfiles(),
        git.of(bob.id).listAccounts(),
        git.of(bob.id).listProfiles(),
        gitSources(/** @type {any} */ ({ services, host })),
        gitIntegrations.list(services, {
          now: t.clock.now(),
          tests: new Map(),
        }),
      ]);
      assert.deepEqual(lists, [[], [], [], [], [], []]);

      const byId = [
        git.getAccount(account.id),
        git.getAccount(account.id, { idOnly: true }),
        git.getAccount('work'),
        git.getAccount(`${account.personId}/work`),
        git.of(bob.id).getAccount(account.id),
        git.updateAccount(account.id, { label: 'taken' }),
        git.of(bob.id).updateAccount(account.id, { secret: 'mine now' }),
        git.recordAccountCheck(account.id, {
          check: { status: 'ok', at: 1, detail: 'x' },
        }),
        git.removeAccount(account.id),
        git.of(bob.id).disconnect(account.id),
        git.of(bob.id).makeDefault('account', account.id),
        git.getProfile(name.id),
        git.of(bob.id).getProfile(name.id),
        git.updateProfile(name.id, { userName: 'Mallory' }),
        git.removeProfile(name.id),
        git.of(bob.id).removeProfile(name.id),
        // A mapping, a profile of Vespiary's, a runner pool, an import.
        git.setMapping(project.id, { accountId: account.id }),
        git.setMapping(project.id, { profileId: name.id }),
        git.createProfile({
          name: 'bot',
          userName: 'Bot',
          userEmail: 'bot@example.org',
          accountId: account.id,
        }),
        withAccount(services, 'github', { options: { account: account.id } }),
        accountRepos(/** @type {any} */ ({ services, host }), account.id),
        repoBranches(
          /** @type {any} */ ({ services, host }),
          account.id,
          'acme/web'
        ),
        pushDefault(
          /** @type {any} */ ({ git, clock: t.clock }),
          'https://github.com/acme/web.git',
          account.id
        ),
      ];
      const answers = await Promise.allSettled(byId);
      answers.forEach((answer, index) => {
        assert.equal(answer.status, 'rejected', `call ${index}`);
        assert.equal(answer.reason.code, 'E_NOT_FOUND', `call ${index}`);
      });

      const resolved = await resolveProject(services, project);
      assert.equal(resolved.account, null);
      assert.equal(resolved.profile, null);
      const none = await git.defaultAccount(HOST);
      assert.equal(none, null);
      const grant = await buildGrant(
        { services, host, log },
        { jobId: 'j_1', projectId: project.id, purpose: 'push', mode: 'rw' }
      );
      assert.equal(grant.transport, null);
      assert.equal(grant.identity, null);

      const overview = fleetTools.find(tool => tool.name === 'git_overview');
      const told = await Promise.all([
        overview?.run(
          {},
          /** @type {any} */ ({ services, ctx: { clock: t.clock } })
        ),
        doctorChecks(services, t.clock.now()),
        services.secrets.list(),
        services.people.get('Alice'),
        services.eventsLog.recent({ limit: 100 }),
      ]);
      const text = JSON.stringify(told);
      assert.doesNotMatch(text, /\bwork\b|gh-alice|alice@example|34\+alice/);

      const own = await mine.listAccounts();
      assert.deepEqual(
        own.map(item => [item.label, item.host, item.lastCheck?.login]),
        [['work', HOST, 'alice']]
      );
    });

    it('are in no export of the configuration', async () => {
      await using t = await createTestServices({ driver });
      await withAlice(t);
      const { services } = t;
      const projects = await services.projects.list();
      const people = await services.people.list();
      const settings = await services.settings.getAll();
      const answers = /** @type {Record<string, unknown>} */ ({
        '/settings': settings,
        '/projects': { projects },
        '/people': { people },
        '/accounts': { accounts: [] },
      });
      /**
       * Answers the reads the export makes, as the API would.
       *
       * @returns {Promise<unknown>} The answer for the path.
       */
      const get = async (/** @type {string} */ path) => answers[path];
      const seed = await exportSeed(/** @type {any} */ ({ get }), {});
      assert.match(JSON.stringify(seed), /Alice/);
      assert.doesNotMatch(
        JSON.stringify(seed),
        /gh-alice|alice@example|34\+alice|noreply/
      );
    });

    it('serve no project under the code from before them', async () => {
      await using t = await createTestServices({ driver });
      const { project, account, mine } = await withAlice(t);
      await mine.makeDefault('account', account.id);
      const before = { git: gitBeforePersonal(t.store) };
      const resolved = await resolveProject(
        /** @type {any} */ (before),
        project
      );
      assert.equal(resolved.account, null);
      assert.equal(resolved.accountFrom, null);
      assert.equal(resolved.profile, null);
      const listed = await before.git.listAccounts();
      assert.equal(listed.length, 1, 'that code lists it, unused');
    });

    it('keep their labels apart and to themselves', async () => {
      await using t = await createTestServices({ driver });
      const { git } = t.services;
      const { bob } = await withAlice(t);
      const input = /** @type {const} */ ({
        label: 'work',
        host: HOST,
        hostType: 'github',
        method: 'token',
        secret: 'another-token',
      });
      const shared = await git.createAccount({ ...input, isDefault: true });
      const own = await git.of(bob.id).createAccount(input);
      assert.deepEqual([shared.label, own.label], ['work', 'work']);
      await assert.rejects(git.of(bob.id).createAccount(input), {
        code: 'E_CONFLICT',
        message: 'git account work already exists',
      });
      const renamed = await git
        .of(bob.id)
        .updateAccount(own.id, { label: 'home' });
      assert.equal(renamed.label, 'home');
      const fallback = await git.defaultAccount(HOST);
      assert.equal(fallback?.id, shared.id);
    });

    it('can never be the default of projects', async () => {
      await using t = await createTestServices({ driver });
      const { mine, account } = await withAlice(t);
      const refused = [
        mine.updateAccount(account.id, { isDefault: true }),
        mine.createAccount({
          label: 'second',
          host: HOST,
          hostType: 'github',
          method: 'token',
          secret: 'token-two',
          isDefault: true,
        }),
      ];
      const results = await Promise.allSettled(refused);
      for (const result of results) {
        assert.equal(result.status, 'rejected');
        assert.equal(result.reason.code, 'E_INVALID');
      }
      const rows = await t.store.all(
        'SELECT is_default FROM git_accounts UNION ALL SELECT is_default FROM git_profiles'
      );
      assert.deepEqual(
        [...new Set(rows.map(row => Number(row.is_default)))],
        [0]
      );
    });

    it('serve no project even where 0.3 marked one as the default', async () => {
      await using t = await createTestServices({ driver });
      const { git } = t.services;
      const { account, project } = await withAlice(t);
      await t.store.run('UPDATE git_accounts SET is_default = 1 WHERE id = ?', [
        account.id,
      ]);
      const none = await git.defaultAccount(HOST);
      assert.equal(none, null);
      const resolved = await resolveProject(t.services, project);
      assert.equal(resolved.account, null);
    });

    it('serve no project even where 0.3 mapped one to it', async () => {
      await using t = await createTestServices({ driver });
      const { services, store } = t;
      const { git } = services;
      const { account, name, project } = await withAlice(t);
      const shared = await git.createAccount({
        label: 'bot',
        host: HOST,
        hostType: 'github',
        method: 'token',
        secret: 'gh-bot-token',
        isDefault: true,
      });
      await git.setMapping(project.id, { tools: true });
      await store.run(
        'UPDATE git_mappings SET account_id = ?, profile_id = ?',
        [account.id, name.id]
      );

      // The project goes on with Vespiary's, and does not hide the others.
      const resolved = await resolveProject(services, project);
      assert.equal(resolved.account?.id, shared.id);
      assert.equal(resolved.profile, null);
      assert.equal(resolved.tools, true);
      const [mapping] = await git.listMappings();
      assert.equal(mapping?.accountId, null);
      assert.equal(mapping?.profileId, null);

      // Only a person's is left out: one that is gone is still an error.
      await store.run('UPDATE git_mappings SET account_id = ?', ['ga_gone']);
      await assert.rejects(resolveProject(services, project), {
        code: 'E_NOT_FOUND',
      });
    });

    it('use the first one connected to a host, or the one made the default', async () => {
      await using t = await createTestServices({ driver });
      const { mine, account } = await withAlice(t);
      t.clock.advance(1000);
      const second = await mine.createAccount({
        label: 'second',
        host: HOST,
        hostType: 'github',
        method: 'token',
        secret: 'token-two',
      });
      const first = await mine.defaultAccount(HOST);
      assert.equal(first?.id, account.id);
      await mine.makeDefault('account', second.id);
      const chosen = await mine.defaultAccount(HOST);
      assert.equal(chosen?.id, second.id);
      await mine.disconnect(second.id);
      const left = await mine.defaultAccount(HOST);
      assert.equal(left?.id, account.id);
      const elsewhere = await mine.defaultAccount('gitlab.com');
      assert.equal(elsewhere, null);
    });

    it('go with their person, secrets included', async () => {
      await using t = await createTestServices({ driver });
      const { services, store } = t;
      const { alice, mine, account } = await withAlice(t);
      const removed = await services.people.remove(alice.id);
      // A sign-in that ends only now stores nothing.
      await assert.rejects(
        mine.createAccount({
          label: 'late',
          host: HOST,
          hostType: 'github',
          method: 'token',
          secret: 'late-token',
        }),
        { code: 'E_NOT_FOUND' }
      );
      assert.deepEqual(removed.git, { accounts: 1, logins: [] });
      for (const table of ['git_accounts', 'git_profiles', 'secrets']) {
        const rows = await store.all(`SELECT * FROM ${table}`);
        assert.deepEqual(rows, [], table);
      }
      await assert.rejects(services.secrets.resolve(account.secretRef), {
        code: 'E_NOT_FOUND',
      });
    });

    it('can be removed when their credential no longer opens', async () => {
      await using t = await createTestServices({ driver });
      const { services, store } = t;
      const { alice, mine, account } = await withAlice(t);
      const second = await connect(t, alice.id, {
        host: 'git.example.com',
        hostType: 'gitea',
        emails: [],
      });
      await store.run('UPDATE secrets SET tag = nonce');
      const listed = await mine.ownAccounts();
      assert.deepEqual(
        listed.map(item => item.lastCheck?.status),
        ['fail', 'fail']
      );
      assert.match(
        String(listed[0]?.lastCheck?.detail),
        /stored credential cannot be opened\. Renew it/
      );
      assert.ok(listed.some(item => item.lastCheck?.login === 'alice'));
      // A test says so too, and stores nothing: the master key may come back.
      const check = await mine.recordAccountCheck(account.id, {
        check: { status: 'fail', at: 5, detail: 'no token' },
      });
      assert.match(check.detail, /stored credential cannot be opened/);
      const row = await store.get(
        'SELECT last_check FROM git_accounts WHERE id = ?',
        [account.id]
      );
      assert.match(JSON.stringify(row?.last_check), /alice/);
      const inbox = await inboxOf(services, alice, t.clock.now());
      assert.ok(inbox.items);
      await mine.disconnect(second.id);
      await services.people.remove(alice.id);
      const left = await store.all('SELECT id FROM secrets');
      assert.deepEqual(left, []);
      await assert.rejects(services.git.of(alice.id).getAccount(account.id), {
        code: 'E_NOT_FOUND',
      });
    });

    it('can be removed whatever 0.3 let use them', async () => {
      await using t = await createTestServices({ driver });
      const { services, store } = t;
      const { git, nodes, people, projects, runners } = services;
      const { alice, mine, account, name, project } = await withAlice(t);
      await nodes.register({
        id: 'n_ci',
        name: 'ci',
        role: 'member',
        version: '1',
      });
      const bot = await git.createProfile({
        name: 'bot',
        userName: 'Bot',
        userEmail: 'bot@example.org',
      });
      const pool = await runners.addPool({
        node: 'n_ci',
        name: 'ci',
        kind: 'github',
        instances: 1,
        options: { scope: 'repo:acme/api' },
      });
      await git.setMapping(project.id, { profileId: bot.id, tools: true });
      const docs = await projects.create({
        name: 'docs',
        sourceKind: 'git',
        source: 'https://github.com/acme/docs.git',
      });
      await git.setMapping(docs.id, {});
      await store.run(
        'UPDATE git_mappings SET profile_id = ? WHERE project_id = ?',
        [name.id, docs.id]
      );
      /** @param {string} id - The account an owner chose there */
      const use = async id => {
        await store.run('UPDATE git_mappings SET account_id = ?', [id]);
        await store.run('UPDATE git_profiles SET account_id = ? WHERE id = ?', [
          id,
          bot.id,
        ]);
        await store.run('UPDATE runner_pools SET options = ? WHERE id = ?', [
          JSON.stringify({ ...pool.options, account: id }),
          pool.id,
        ]);
      };
      await use(account.id);
      await mine.disconnect(account.id);

      // The project goes on with what else its mapping says.
      const resolved = await resolveProject(services, project);
      assert.equal(resolved.account, null);
      assert.equal(resolved.profile?.id, bot.id);
      assert.equal(resolved.profile?.accountId, null);
      assert.equal(resolved.tools, true);
      const other = await resolveProject(services, docs);
      assert.equal(other.profile, null);

      const next = await connect(t, alice.id, {
        host: HOST,
        hostType: 'github',
      });
      await use(next.id);
      await people.remove(alice.id);
      const left = await git.listAllAccounts();
      assert.deepEqual(left, []);
    });

    it('leave no name behind, however it lost its account', async () => {
      await using t = await createTestServices({ driver });
      const { services, store } = t;
      const { alice, mine, account } = await withAlice(t);
      const email = '34+alice@users.noreply.github.com';
      for (let round = 0; round < 5; round++) {
        const hub = await connect(t, alice.id, {
          host: 'gitlab.com',
          hostType: 'gitlab',
          emails: ['more@example.org'],
        });
        await Promise.allSettled([
          mine.addName({
            name: 'Alice',
            email: 'more@example.org',
            account: hub.id,
          }),
          mine.disconnect(hub.id),
        ]);
        const names = await mine.listProfiles();
        assert.deepEqual(
          names.map(name => name.accountId),
          [account.id],
          `round ${round}`
        );
      }

      const lost = await mine.addName({
        name: 'Alice',
        email,
        account: account.id,
      });
      await store.run('UPDATE git_profiles SET account_id = ? WHERE id = ?', [
        'ga_gone',
        lost.id,
      ]);
      await mine.addName({ name: 'Alice', email, account: account.id });
      await services.people.remove(alice.id);
      const left = await store.all('SELECT id FROM git_profiles');
      assert.deepEqual(left, []);
    });

    it('are not stored once somebody else gave their person a passkey', async () => {
      await using t = await createTestServices({ driver });
      const { kv, people, git, webSessions } = t.services;
      const { alice, bob, mine } = await withAlice(t);
      /**
       * @param {string} id - The passkey @param {string} by - Who gives it
       * @returns {Promise<{ credential: WebAuthnCredential; person: Person; git: GitGone; }>} The passkey, person and removed Git records.
       */
      const give = (id, by) =>
        webSessions.addPasskeyFor({
          credential: { id, userLabel: id, publicKey: new Uint8Array([1]) },
          person: alice.id,
          by,
        });
      const start = await mine.passkeyGiven();
      await give('own', alice.id);
      const same = await mine.passkeyGiven();
      assert.equal(same, start, 'a second device of hers changes nothing');

      for (let round = 0; round < 5; round++) {
        t.clock.advance(1000);
        const given = await mine.passkeyGiven();
        await Promise.allSettled([
          give(`phone-${round}`, bob.id),
          kv.transaction(async () => {
            await mine.assertPasskeysSame(given);
            await mine.createAccount({
              label: `late-${round}`,
              host: HOST,
              hostType: 'github',
              method: 'token',
              secret: 'gh-late-token',
            });
          }),
        ]);
        const left = await mine.listAccounts();
        assert.deepEqual(left, [], `round ${round}`);
        await assert.rejects(
          kv.transaction(() => mine.assertPasskeysSame(given)),
          { code: 'E_CONFLICT', message: /gave you a passkey meanwhile/ }
        );
      }

      // One that costs nothing does not hide what an earlier one did.
      const lost = await git.disconnectedBy(alice.id);
      assert.equal(lost?.by, 'Bob');
      t.clock.advance(1000);
      await give('late', bob.id);
      const still = await git.disconnectedBy(alice.id);
      assert.deepEqual(still, lost);
      const nora = await people.create({ name: 'Nora', roles: ['member'] });
      await webSessions.addPasskeyFor({
        credential: {
          id: 'nora',
          userLabel: 'nora',
          publicKey: new Uint8Array([1]),
        },
        person: nora.id,
        by: bob.id,
      });
      const nothing = await git.disconnectedBy(nora.id);
      assert.equal(nothing, undefined, 'who had none is told nothing');
    });

    it('are at most 20, and mask only what a host confirmed', async () => {
      await using t = await createTestServices({ driver });
      const { git, secrets } = t.services;
      const { alice, mine } = await withAlice(t);
      const line = 'if (user.isAdmin === true) return grantEverything(user);';
      const typed = /** @type {const} */ ([
        ['git.plain.example', 'generic', 'token', 'the-usual'],
        ['github.com', 'github', 'ssh', line],
      ]);
      for (const [host, hostType, method, secret] of typed) {
        await mine.createAccount({
          label: `${host} ${method}`,
          host,
          hostType,
          method,
          secret,
        });
      }
      const mask = await secrets.masker();
      assert.equal(mask(`${line} the-usual`), `${line} the-usual`);
      assert.doesNotMatch(mask('x = gh-alice-token'), /alice/);
      const issue = await secrets.scrubWithKnownSecrets(
        { title: 'the-usual login fails' },
        'gh-grant-token'
      );
      assert.deepEqual(issue, { title: 'the-usual login fails' });
      // Vespiary's own are masked whatever the host.
      await git.createAccount({
        label: 'plain',
        host: 'git.plain.example',
        hostType: 'generic',
        method: 'token',
        secret: 'shared-plain-token',
      });
      const other = await secrets.masker();
      assert.doesNotMatch(other('x = shared-plain-token'), /plain/);

      const accounts = await mine.listAccounts();
      for (let index = accounts.length; index < 20; index++) {
        await connect(t, alice.id, {
          host: `git${index}.example.com`,
          hostType: 'gitea',
        });
      }
      await assert.rejects(
        connect(t, alice.id, { host: 'gitlab.com', hostType: 'gitlab' }),
        { code: 'E_CONFLICT', message: /at most 20 Git accounts/ }
      );
    });

    it('go too when an older cluster member removed the person', async () => {
      await using t = await createTestServices({ driver });
      const { services, store } = t;
      const { alice, bob } = await withAlice(t);
      await services.git.of(bob.id).createAccount({
        label: 'kept',
        host: HOST,
        hostType: 'github',
        method: 'token',
        secret: 'gh-bob-token',
      });
      await store.run('DELETE FROM people WHERE id = ?', [alice.id]);
      await services.git.forgetRemoved();
      const left = await services.git.listAllAccounts();
      assert.deepEqual(
        left.map(account => account.personId),
        [bob.id]
      );
      const secrets = await store.all('SELECT id FROM secrets');
      assert.equal(secrets.length, 1);
    });

    it('keep their secrets out of the hands of owners', async () => {
      await using t = await createTestServices({ driver });
      const { secrets } = t.services;
      const { account } = await withAlice(t);
      const id = String(account.secretRef).slice('secret:'.length);
      await assert.rejects(secrets.get(id), { code: 'E_NOT_FOUND' });
      await assert.rejects(secrets.assertNotPersonal(id), {
        code: 'E_NOT_FOUND',
      });
      // One of Vespiary's that no longer opens can still be removed.
      const broken = await secrets.create({ label: 'old', value: 'x' });
      await t.store.run('UPDATE secrets SET tag = nonce WHERE id = ?', [
        broken.id,
      ]);
      await secrets.assertNotPersonal(broken.id);
      await secrets.remove(broken.id);
      await assert.rejects(secrets.toRef(String(account.secretRef)), {
        code: 'E_NOT_FOUND',
      });
      const listed = await secrets.list();
      assert.deepEqual(listed, []);
    });
  });

  describe(`the names people commit as (${driver})`, () => {
    it('count everywhere from GitHub or GitLab, and from another host only there', async () => {
      await using t = await createTestServices({ driver });
      const { people, git } = t.services;
      const { id } = await people.create({ name: 'Alice', roles: ['member'] });
      const mine = git.of(id);
      const gitea = await connect(t, id, {
        host: 'git.example.com',
        hostType: 'gitea',
        emails: ['alice@example.com'],
      });
      const plain = await connect(t, id, {
        host: 'git.plain.example',
        hostType: 'generic',
      });
      await mine.addName({
        name: 'Alice',
        email: 'alice@example.com',
        account: gitea.id,
      });
      await mine.addName({
        name: 'Alice',
        email: 'typed@example.com',
        account: plain.id,
      });

      const hosts = [
        'github.com',
        'gitlab.com',
        'git.example.com',
        'git.plain.example',
      ];
      /**
       * The address used on each host.
       * @returns {Promise<(string | null)[]>} The addresses used by host.
       */
      const used = async () => {
        const found = await Promise.all(
          hosts.map(host => mine.defaultProfile(host))
        );

        return found.map(item => item?.profile.userEmail ?? null);
      };
      const before = await used();
      assert.deepEqual(before, [
        null,
        null,
        'alice@example.com',
        'typed@example.com',
      ]);

      const hub = await connect(t, id, {
        host: 'github.com',
        hostType: 'github',
        emails: ['alice@example.org'],
      });
      await mine.addName({
        name: 'Alice',
        email: 'ALICE@example.org',
        account: hub.id,
      });
      const after = await used();
      assert.deepEqual(after, [
        'alice@example.org',
        'alice@example.org',
        'alice@example.com',
        'typed@example.com',
      ]);
    });

    it('take only an address the host confirmed', async () => {
      await using t = await createTestServices({ driver });
      const { people, git } = t.services;
      const { id } = await people.create({ name: 'Alice', roles: ['member'] });

      for (const [host, hostType] of [
        ['github.com', 'github'],
        ['gitlab.com', 'gitlab'],
        ['git.example.com', 'gitea'],
      ]) {
        const account = await connect(t, id, {
          host: String(host),
          hostType,
          emails: [`alice@${host}`],
        });
        await assert.rejects(
          git.of(id).addName({
            name: 'Alice',
            email: 'other@example.org',
            account: account.id,
          }),
          { code: 'E_INVALID', message: /has not confirmed this address/ },
          String(host)
        );
      }
    });

    it('refuse an address of somebody else, but not one typed for a plain host', async () => {
      await using t = await createTestServices({ driver });
      const { people, git } = t.services;
      const alice = await people.create({ name: 'Alice', roles: ['member'] });
      const bob = await people.create({ name: 'Bob', roles: ['member'] });
      const plain = await connect(t, bob.id, {
        host: 'git.plain.example',
        hostType: 'generic',
      });
      // Typed first: it proves nothing, so it cannot lock Alice out.
      await git.of(bob.id).addName({
        name: 'Bob',
        email: 'alice@example.org',
        account: plain.id,
      });
      const hub = await connect(t, alice.id, {
        host: 'github.com',
        hostType: 'github',
        emails: ['alice@example.org', '34+alice@users.noreply.github.com'],
      });
      await git.of(alice.id).addName({
        name: 'Alice',
        email: 'alice@example.org',
        account: hub.id,
      });

      for (const email of [
        'Alice@Example.org',
        '34+somebody@users.noreply.github.com',
        'alice@users.noreply.github.com',
      ]) {
        await assert.rejects(
          git.of(bob.id).addName({ name: 'Bob', email, account: plain.id }),
          { code: 'E_CONFLICT', message: /belongs to somebody else here/ },
          email
        );
      }

      // GitHub says whose it is, so what Bob typed is used no more, and it
      // does not keep Alice off that host.
      const names = await git.of(bob.id).ownNames();
      assert.deepEqual(
        names.map(name => name.confirmed),
        [false]
      );
      const used = await git.of(bob.id).defaultProfile('git.plain.example');
      assert.equal(used, null);
      const hers = await connect(t, alice.id, {
        host: 'git.plain.example',
        hostType: 'generic',
      });
      await assert.rejects(
        git.of(alice.id).addName({
          name: 'Alice',
          email: 'alice@example.org',
          account: hers.id,
        }),
        { message: 'you already commit as alice@example.org' }
      );
      await git.of(alice.id).disconnect(hub.id);
      const again = await git.of(bob.id).ownNames();
      assert.equal(again[0]?.confirmed, true);
    });

    it('may be typed for a plain host by whom another host confirmed them', async () => {
      await using t = await createTestServices({ driver });
      const { people, git } = t.services;
      const alice = await people.create({ name: 'Alice', roles: ['member'] });
      const bob = await people.create({ name: 'Bob', roles: ['member'] });
      const plain = { host: 'git.plain.example', hostType: 'generic' };
      const his = await connect(t, bob.id, plain);
      const email = 'alice@example.org';
      await git.of(bob.id).addName({ name: 'Bob', email, account: his.id });
      const hers = await connect(t, alice.id, plain);
      const name = { name: 'Alice', email, account: hers.id };
      await assert.rejects(git.of(alice.id).addName(name), {
        message: /belongs to somebody else here/,
      });
      await connect(t, alice.id, {
        host: 'github.com',
        hostType: 'github',
        emails: [email],
      });
      await git.of(alice.id).addName(name);
      const used = await git.of(alice.id).defaultProfile(plain.host);
      assert.equal(used?.profile.userEmail, email);
    });

    it('take the same address on every host where it does not count yet', async () => {
      await using t = await createTestServices({ driver });
      const { people, git } = t.services;
      const email = 'bob@example.com';
      const hosts = /** @type {const} */ ([
        ['git.example.com', 'gitea'],
        ['git.plain.example', 'generic'],
        ['github.com', 'github'],
      ]);
      /**
       * Adds the address on each host in turn.
       *
       * @param {string} person - A new person
       * @param {typeof hosts[number][]} order - The hosts
       * @returns {Promise<{ mine: ReturnType<TestServices['services']['git']['of']>; added: Record<string, string>; }>} The person's accounts and the added addresses.
       */
      const add = async (person, order) => {
        const { id } = await people.create({ name: person, roles: ['member'] });
        /** @type {Record<string, string>} */
        const added = {};
        for (const [host, hostType] of order) {
          const account = await connect(t, id, {
            host,
            hostType,
            emails: hostType === 'generic' ? undefined : [email],
          });
          added[host] = account.id;
          const name = { name: person, email, account: account.id };
          await git.of(id).addName(name);
          await assert.rejects(git.of(id).addName(name), {
            code: 'E_CONFLICT',
            message: `you already commit as ${email}`,
          });
        }

        return { mine: git.of(id), added };
      };

      const { mine, added } = await add('Bob', [...hosts]);
      const names = await mine.ownNames();
      assert.deepEqual(
        names.map(name => [name.onlyOn, name.confirmed]).toSorted(),
        [
          ['git.example.com', true],
          ['git.plain.example', true],
          [null, true],
        ].toSorted()
      );
      for (const host of [...hosts.map(([name]) => name), 'gitlab.com']) {
        const used = await mine.defaultProfile(host);
        assert.equal(used?.profile.userEmail, email, host);
      }
      // What GitHub confirmed goes with it, and is not there twice.
      await mine.disconnect(String(added['github.com']));
      const left = await mine.ownNames();
      assert.deepEqual(left.map(name => name.onlyOn).toSorted(), [
        'git.example.com',
        'git.plain.example',
      ]);
      // It counts everywhere from GitHub, so nowhere else needs it.
      const { id } = await people.create({ name: 'Cleo', roles: ['member'] });
      const hub = await connect(t, id, {
        host: 'github.com',
        hostType: 'github',
        emails: ['cleo@example.com'],
      });
      const tea = await connect(t, id, {
        host: 'git.example.com',
        hostType: 'gitea',
        emails: ['cleo@example.com'],
      });
      const name = { name: 'Cleo', email: 'cleo@example.com' };
      await git.of(id).addName({ ...name, account: hub.id });
      await assert.rejects(git.of(id).addName({ ...name, account: tea.id }), {
        code: 'E_CONFLICT',
      });
    });

    it('stay the same after a new login on GitHub', async () => {
      await using t = await createTestServices({ driver });
      const { people, git } = t.services;
      const { id } = await people.create({ name: 'Alice', roles: ['member'] });
      const mine = git.of(id);
      const hub = await connect(t, id, {
        host: 'github.com',
        hostType: 'github',
        emails: ['34+alice@users.noreply.github.com'],
      });
      await mine.addName({
        name: 'Alice',
        email: '34+alice@users.noreply.github.com',
        account: hub.id,
      });
      await mine.recordAccountCheck(hub.id, {
        check: { status: 'ok', at: 1, detail: '' },
        emails: ['34+alice-new@users.noreply.github.com'],
      });
      const [name] = await mine.ownNames();
      assert.equal(name?.confirmed, true);
    });

    it('are chosen for one host without a change to those of others', async () => {
      await using t = await createTestServices({ driver });
      const { people, git } = t.services;
      const { id } = await people.create({ name: 'Alice', roles: ['member'] });
      const mine = git.of(id);
      const hub = await connect(t, id, {
        host: 'github.com',
        hostType: 'github',
        emails: ['one@example.org', 'two@example.org'],
      });
      const plain = await connect(t, id, {
        host: 'git.plain.example',
        hostType: 'generic',
      });
      /** @type {Record<string, string>} */
      const ids = {};
      for (const [email, account] of [
        ['one@example.org', hub.id],
        ['two@example.org', hub.id],
        ['three@example.org', plain.id],
        ['four@example.org', plain.id],
      ]) {
        t.clock.advance(1000);
        const added = await mine.addName({
          name: 'Alice',
          email: String(email),
          account: String(account),
        });
        ids[String(email)] = added.id;
      }
      /**
       * The address used on GitHub, and on the plain host.
       * @returns {Promise<(string | undefined)[]>} The addresses used by host.
       */
      const used = async () => {
        const found = await Promise.all([
          mine.defaultProfile('github.com'),
          mine.defaultProfile('git.plain.example'),
        ]);

        return found.map(item => item?.profile.userEmail);
      };
      await mine.makeDefault('profile', String(ids['four@example.org']));
      const first = await used();
      assert.deepEqual(first, ['one@example.org', 'four@example.org']);
      await mine.makeDefault('profile', String(ids['two@example.org']));
      const second = await used();
      assert.deepEqual(second, ['two@example.org', 'four@example.org']);
    });

    it("may be Vespiary's own, whose profile keeps working", async () => {
      await using t = await createTestServices({ driver });
      const { people, git } = t.services;
      const claudio = await people.create({
        name: 'Claudio',
        roles: ['owner'],
      });
      const nora = await people.create({ name: 'Nora', roles: ['owner'] });
      const shared = await git.createProfile({
        name: 'default',
        userName: 'Claudio',
        userEmail: 'claudio@example.org',
        isDefault: true,
      });
      const hub = await connect(t, claudio.id, {
        host: 'github.com',
        hostType: 'github',
        emails: ['claudio@example.org', '12+claudio@users.noreply.github.com'],
      });
      await git.of(claudio.id).addName({
        name: 'Claudio',
        email: 'claudio@example.org',
        account: hub.id,
      });

      // What exists stays, also when something else of it changes.
      const renamed = await git.updateProfile(
        shared.id,
        { userName: 'Claudio W', userEmail: 'Claudio@example.org' },
        nora.id
      );
      assert.equal(renamed.userName, 'Claudio W');
      const found = await git.defaultProfile('github.com');
      assert.equal(found?.profile.id, shared.id);

      const input = {
        name: 'other',
        userName: 'Not Claudio',
        userEmail: '12+anything@users.noreply.github.com',
      };
      const other = await git.createProfile({
        name: 'bot',
        userName: 'Bot',
        userEmail: 'bot@example.org',
      });
      for (const by of [nora.id, null, undefined]) {
        await assert.rejects(git.createProfile(input, by), {
          code: 'E_CONFLICT',
          message: /belongs to somebody who connected a Git account here/,
        });
        await assert.rejects(
          git.updateProfile(other.id, { userEmail: 'claudio@example.org' }, by),
          { code: 'E_CONFLICT' }
        );
      }
      const own = await git.createProfile(input, claudio.id);
      assert.equal(own.userEmail, input.userEmail);
    });

    it('are not used once the host no longer confirms the address', async () => {
      await using t = await createTestServices({ driver });
      const { people, git } = t.services;
      const { id } = await people.create({ name: 'Alice', roles: ['member'] });
      const mine = git.of(id);
      const hub = await connect(t, id, {
        host: 'github.com',
        hostType: 'github',
        emails: ['old@example.org', 'new@example.org'],
      });
      const old = await mine.addName({
        name: 'Alice',
        email: 'old@example.org',
        account: hub.id,
      });
      t.clock.advance(1000);
      await mine.addName({
        name: 'Alice',
        email: 'new@example.org',
        account: hub.id,
      });
      await mine.makeDefault('profile', old.id);
      const first = await mine.defaultProfile('github.com');
      assert.equal(first?.profile.id, old.id);
      await mine.recordAccountCheck(hub.id, {
        check: { status: 'ok', at: 1, detail: '' },
        emails: ['new@example.org'],
      });
      const next = await mine.defaultProfile('github.com');
      assert.equal(next?.profile.userEmail, 'new@example.org');
      const names = await mine.ownNames();
      assert.deepEqual(
        names.map(name => [name.profile.userEmail, name.confirmed]),
        [
          ['new@example.org', true],
          ['old@example.org', false],
        ]
      );

      // Another account confirms both. What is not used stands in nobody's
      // way, and does not come back by itself.
      const other = await mine.createAccount({
        label: 'other',
        host: 'github.com',
        hostType: 'github',
        method: 'token',
        secret: 'token-other',
      });
      await mine.recordAccountCheck(other.id, {
        check: { status: 'ok', at: 1, detail: 'ok' },
        emails: ['old@example.org', 'new@example.org'],
      });
      const input = { name: 'A', email: 'old@example.org', account: other.id };
      const again = await mine.addName(input);
      await assert.rejects(mine.addName(input), { code: 'E_CONFLICT' });
      await mine.removeProfile(again.id);
      await mine.disconnect(hub.id);
      const left = await mine.ownNames();
      assert.deepEqual(
        left.map(name => name.profile.userEmail),
        ['new@example.org']
      );
    });

    it('go to another account that confirms them, or away, with theirs', async () => {
      await using t = await createTestServices({ driver });
      const { people, git } = t.services;
      const { id } = await people.create({ name: 'Alice', roles: ['member'] });
      const mine = git.of(id);
      const hub = await connect(t, id, {
        host: 'github.com',
        hostType: 'github',
        emails: ['alice@example.org', '34+alice@users.noreply.github.com'],
      });
      const lab = await connect(t, id, {
        host: 'gitlab.com',
        hostType: 'gitlab',
        emails: ['alice@example.org'],
      });
      for (const email of [
        'alice@example.org',
        '34+alice@users.noreply.github.com',
      ]) {
        await mine.addName({ name: 'Alice', email, account: hub.id });
      }
      await mine.disconnect(hub.id);
      const left = await mine.listProfiles();
      assert.deepEqual(
        left.map(item => [item.userEmail, item.accountId]),
        [['alice@example.org', lab.id]]
      );
    });

    it('stay where they count when an account of another host goes', async () => {
      for (const chosen of [false, true]) {
        await using t = await createTestServices({ driver });
        const { people, git } = t.services;
        const { id } = await people.create({
          name: 'Alice',
          roles: ['member'],
        });
        const mine = git.of(id);
        const tea = await connect(t, id, {
          host: 'git.example.com',
          hostType: 'gitea',
          emails: ['home@example.org'],
        });
        const home = await mine.addName({
          name: 'Home',
          email: 'home@example.org',
          account: tea.id,
        });
        t.clock.advance(1000);
        const hub = await connect(t, id, {
          host: 'github.com',
          hostType: 'github',
          emails: ['work@example.org', 'home@example.org'],
        });
        const work = await mine.addName({
          name: 'Work',
          email: 'work@example.org',
          account: hub.id,
        });
        if (chosen) {
          await mine.makeDefault('profile', home.id);
          await mine.makeDefault('profile', work.id);
        }
        await mine.disconnect(tea.id);
        const used = await mine.defaultProfile('github.com');
        assert.equal(used?.profile.userEmail, 'work@example.org');
        const left = await mine.listProfiles();
        assert.deepEqual(
          left.map(item => item.id),
          [work.id]
        );
      }
    });

    it('stay the default of a host although the same one counts everywhere', async () => {
      await using t = await createTestServices({ driver });
      const { people, git } = t.services;
      const { id } = await people.create({ name: 'Alice', roles: ['member'] });
      const mine = git.of(id);
      const host = 'git.example.com';
      const [home, zed] = ['home@example.org', 'zed@example.org'];
      const one = await connect(t, id, {
        host,
        hostType: 'gitea',
        label: 'one',
        emails: [home],
      });
      const two = await connect(t, id, {
        host,
        hostType: 'gitea',
        label: 'two',
        emails: [home, zed],
      });
      const hub = await connect(t, id, {
        host: 'github.com',
        hostType: 'github',
        emails: [home],
      });
      /** @type {string[]} */
      const names = [];

      for (const [email, account] of /** @type {const} */ ([
        [home, one],
        [zed, two],
        [home, hub],
      ])) {
        const added = await mine.addName({
          name: 'Alice',
          email,
          account: account.id,
        });
        names.push(added.id);
      }

      await mine.makeDefault('profile', String(names[0]));
      await mine.disconnect(one.id);
      const used = await mine.defaultProfile(host);
      assert.equal(used?.profile.id, names[0]);
      assert.equal(used?.profile.accountId, two.id);
    });

    it('go when the same one is there from another account of the host', async () => {
      await using t = await createTestServices({ driver });
      const { people, git } = t.services;
      const { id } = await people.create({ name: 'Alice', roles: ['member'] });
      const mine = git.of(id);
      const email = 'home@example.org';
      /**
       * @param {string} label - What the account is called
       * @returns {Promise<{ account: string; name: string; }>} The account and its name.
       */
      const add = async label => {
        const account = await connect(t, id, {
          host: 'git.example.com',
          hostType: 'gitea',
          label,
          emails: [email],
        });
        const name = await mine.addName({
          name: 'Alice',
          email,
          account: account.id,
        });

        return { account: account.id, name: name.id };
      };
      /**
       * @param {string} account - The account
       * @param {string[]} emails - What its host confirms now
       * @returns {any} The confirmed account.
       */
      const confirm = (account, emails) =>
        mine.recordAccountCheck(account, {
          check: { status: 'ok', at: 1, detail: 'ok' },
          emails,
        });

      const one = await add('one');
      await confirm(one.account, []);
      const two = await add('two');
      await confirm(one.account, [email]);
      await mine.disconnect(one.account);
      const left = await mine.listProfiles();
      assert.deepEqual(
        left.map(item => item.id),
        [two.name]
      );
    });
  });
}

it('keeps the gh logins of people, and renews them', async () => {
  await using t = await createTestServices();
  const { git, people } = t.services;
  const { id } = await people.create({ name: 'Alice', roles: ['member'] });
  const dir = 'a'.repeat(32);
  const account = await git.of(id).createAccount({
    label: 'work',
    host: HOST,
    hostType: 'github',
    method: 'cli',
    secret: JSON.stringify({
      cli: 'gh',
      dir,
      accessToken: 'gho_old_token',
      owner: 'local',
      refreshedAt: 1,
      expiresAt: 2,
    }),
  });
  const home = t.paths.home;
  const logins = join(home, 'git', 'cli-logins');
  await mkdir(join(logins, dir), { recursive: true });
  await mkdir(join(logins, 'b'.repeat(32)));
  const swept = await sweepCliLogins(t.services, home);
  assert.deepEqual(swept, ['b'.repeat(32)]);
  const kept = await readdir(logins);
  assert.deepEqual(kept, [dir]);

  await mkdir(join(logins, dir, 'gh'));
  await writeFile(join(logins, dir, 'gh', 'token'), 'gho_new_token');
  await refreshCliAccounts({
    services: t.services,
    host: {
      fetch: async () => Response.json({ login: 'alice' }),
      now: () => t.clock.now(),
      home,
      gh: fileURLToPath(import.meta.resolve('#test/fake-git-cli.mjs')),
    },
  });
  const secret = await t.services.secrets.resolve(account.secretRef);
  const renewed = JSON.parse(String(secret));
  assert.equal(renewed.accessToken, 'gho_new_token');
  assert.equal(renewed.refreshedAt, t.clock.now());
});
