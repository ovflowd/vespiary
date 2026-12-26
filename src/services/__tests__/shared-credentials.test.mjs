/** @import { Account, SettingsEntry } from '../types.d.ts' */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { HOUR_MS } from '#core/constants.mjs';
import { overlap } from '#test/overlap.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

/** @import { TestServices } from '#test/types.d.ts' */

/**
 * Points the voice setting at a secret the way older versions allowed.
 *
 * @param {TestServices} t - The services
 * @param {string | null} ref - The secret
 */
const borrow = async ({ services, store }, ref) => {
  const { value } = await services.settings.update('messaging', {
    progress: { level: 'quiet' },
  });
  value.voice.openai.apiKey = ref;
  await store.run('UPDATE settings SET value = ? WHERE key = ?', [
    JSON.stringify(value),
    'messaging',
  ]);
  services.settings.invalidate();
};

/**
 * What the voice setting would send.
 *
 * @param {TestServices} t - The services
 * @returns {Promise<string | null>} The key
 */
const voiceKey = async ({ services }) => {
  const { voice } = await services.settings.get('messaging');

  return services.secrets.resolve(voice.openai.apiKey);
};

/**
 * @typedef {object} Owner
 * @property {string} column - Where the record names its secret
 * @property {(t: TestServices) => Promise<string>} create - Adds the record
 * with the credential `old`, and returns its id
 * @property {(t: TestServices, id: string, value: string) => Promise<unknown>} replace
 * - Gives it another credential
 * @property {(t: TestServices, id: string) => Promise<unknown>} read - Its
 * credential
 * @property {(t: TestServices, id: string) => Promise<unknown>} remove -
 * Deletes it
 */

/**
 * A Git account's stored credential.
 *
 * @param {TestServices} t - The services
 * @param {string} id - The account
 * @returns {Promise<string>} The credential
 */
const readGit = async ({ services }, id) => {
  const account = await services.git.getAccount(id);

  return services.git.secretSnapshot(account);
};

/** @type {Record<string, Owner>} */
const OWNERS = {
  'a Git account': {
    column: 'git_accounts.secret_ref',
    create: async ({ services }) => {
      const { id } = await services.git.createAccount({
        label: 'lab',
        host: 'gitlab.example.com',
        hostType: 'gitlab',
        method: 'token',
        secret: 'old',
      });

      return id;
    },
    replace: ({ services }, id, secret) =>
      services.git.updateAccount(id, {
        apiUrl: 'https://new.example/api/v4',
        secret,
      }),
    read: readGit,
    remove: ({ services }, id) => services.git.removeAccount(id),
  },
  'a managed connection': {
    column: 'git_accounts.secret_ref',
    create: async ({ services }) => {
      const { id } = await services.git.createAccount(
        {
          label: 'managed',
          host: 'gitlab.example.com',
          hostType: 'gitlab',
          method: 'token',
          secret: 'old',
        },
        /** @type {any} */ ({ needs: {} })
      );

      return id;
    },
    replace: async ({ services }, id, secret) => {
      const { connection, connectionRevision } =
        await services.git.getAccount(id);

      return services.git.updateAccount(
        id,
        { secret },
        { state: connection ?? undefined, revision: connectionRevision ?? 0 }
      );
    },
    read: readGit,
    remove: ({ services }, id) => services.git.removeAccount(id),
  },
  'a gh or glab login': {
    column: 'git_accounts.secret_ref',
    create: async ({ services }) => {
      const { id } = await services.git.createAccount({
        label: 'cli',
        host: 'gitlab.example.com',
        hostType: 'gitlab',
        method: 'cli',
        secret: 'old',
      });

      return id;
    },
    replace: async ({ services }, id, next) => {
      const account = await services.git.getAccount(id);

      return services.git.refreshCliSecret(account, 'old', {
        next,
        expiresAt: null,
      });
    },
    read: readGit,
    remove: ({ services }, id) => services.git.removeAccount(id),
  },
  'a file remote': {
    column: 'file_remotes.secret_ref',
    create: async ({ services }) => {
      const { id } = await services.fileRemotes.create({
        name: 'nas',
        kind: 'smb',
        host: 'old.example',
        user: 'me',
        share: 'docs',
        password: 'old',
      });

      return id;
    },
    replace: ({ services }, id, password) =>
      services.fileRemotes.update(id, { host: 'new.example', password }),
    read: async ({ services }, id) => {
      const { credentials } = await services.fileRemotes.getWithCredentials(id);

      return credentials.password;
    },
    remove: ({ services }, id) => services.fileRemotes.remove(id),
  },
  'a provider account': {
    column: 'accounts.secret_id',
    create: async ({ services }) => {
      const { id } = await services.accounts.create({
        provider: 'codex',
        label: 'work',
        authKind: 'api_key',
        secret: 'old',
      });

      return id;
    },
    replace: ({ services }, id, secret) =>
      services.accounts.update(id, { secret }),
    read: ({ services }, id) => services.accounts.credential(id),
    remove: ({ services }, id) => services.accounts.remove(id),
  },
  'a runner pool': {
    column: 'runner_pools.secret_ref',
    create: async ({ services }) => {
      await services.nodes.register({
        id: 'n1',
        name: 'box',
        role: 'standalone',
        version: '1',
      });
      const { id } = await services.runners.addPool({
        node: 'n1',
        kind: 'claude',
        instances: 1,
        secret: 'old',
      });

      return id;
    },
    replace: ({ services }, id, value) => services.runners.setSecret(id, value),
    read: ({ services }, id) => services.runners.revealSecret(id),
    remove: ({ services }, id) =>
      services.runners.removePool(id, { deleteSecret: true }),
  },
};

/**
 * A signing profile with its private key.
 *
 * @param {string} secret - The key
 * @returns {{ name: string, userName: string, userEmail: string, signing:
 * 'ssh', publicKey: string, secret: string }}
 */
const signer = secret => ({
  name: 'signer',
  userName: 'Me',
  userEmail: 'me@example.com',
  signing: /** @type {const} */ ('ssh'),
  publicKey: 'ssh-ed25519 AAAA',
  secret,
});

/** Every kind of record that keeps a credential. */
const ALL_OWNERS = Object.entries({
  ...OWNERS,
  /** @type {Owner} */
  'a Git profile': {
    column: 'git_profiles.secret_ref',
    create: async ({ services }) => {
      const { id } = await services.git.createProfile(signer('old'));

      return id;
    },
    replace: ({ services }, id, secret) =>
      services.git.updateProfile(id, { replacement: signer(secret) }),
    read: async ({ services }, id) => {
      const { secretRef } = await services.git.getProfile(id);

      return services.secrets.resolve(secretRef);
    },
    remove: ({ services }, id) => services.git.removeProfile(id),
  },
});

/** The records that never use a secret a person added. */
const PRIVATE_OWNERS = ALL_OWNERS.filter(
  ([name]) => name !== 'a provider account'
);

/**
 * The reference a record holds.
 *
 * @param {TestServices} t - The services
 * @param {Owner} owner - The kind of record
 * @param {string} id - The record
 * @returns {Promise<string>} `secret:<id>`
 */
const refOf = async ({ store }, { column }, id) => {
  const [table, field] = column.split('.');
  const row = await store.get(
    `SELECT ${field} AS held FROM ${table} WHERE id = ?`,
    [id]
  );

  return `secret:${String(row?.held).replace('secret:', '')}`;
};

/**
 * Gives a record's secret an id from before 0.3.0, which does not say who made
 * it, and seals its value again for that id.
 *
 * @param {TestServices} t - The services
 * @param {string} column - Where the record names its secret
 * @param {string} id - The record
 * @returns {Promise<string>} `secret:<id>`
 */
const makeLegacy = async (t, column, id) => {
  const [table, field] = column.split('.');
  const row = await t.store.get(
    `SELECT ${field} AS held FROM ${table} WHERE id = ?`,
    [id]
  );
  const held = String(row?.held);
  const before = held.replace('secret:', '');
  const legacy = before.slice(0, -'owned'.length);
  const value = await t.services.secrets.reveal(before);

  await t.store.run(`UPDATE ${table} SET ${field} = NULL WHERE id = ?`, [id]);
  await t.store.run('UPDATE secrets SET id = ? WHERE id = ?', [legacy, before]);
  await t.services.secrets.update(legacy, value);
  await t.store.run(`UPDATE ${table} SET ${field} = ? WHERE id = ?`, [
    held.replace(before, legacy),
    id,
  ]);

  return `secret:${legacy}`;
};

for (const driver of DRIVERS) {
  describe(`shared credentials (${driver})`, () => {
    for (const action of ['remove', 'clear']) {
      for (const first of ['setting', 'account']) {
        it(`keeps a manual secret on account detach (${action}, ${first} first)`, async () => {
          await using t = await createTestServices({ driver });
          const { accounts, secrets, settings } = t.services;
          const added = await secrets.create({
            kind: 'runner-environment',
            label: 'my key',
            value: 'sk-both',
          });
          const { id } = await accounts.create({
            provider: 'codex',
            label: 'work',
            authKind: 'cli_login',
            secret: added.ref,
          });
          await settings.update('messaging', {
            voice: { openai: { apiKey: added.ref } },
          });
          const detachSetting = () =>
            settings.update('messaging', {
              voice: { openai: { apiKey: null } },
            });
          const detachAccount = () =>
            action === 'remove'
              ? accounts.remove(id)
              : accounts.update(id, { secret: null });

          if (first === 'setting') {
            await detachSetting();
            await detachAccount();
          } else {
            await detachAccount();
            await detachSetting();
          }

          const kept = await secrets.resolve(added.ref);
          assert.equal(kept, 'sk-both');
        });
      }
    }

    it('ignores a credential ref in the voice model during cleanup', async () => {
      await using t = await createTestServices({ driver });
      const owner = OWNERS['a provider account'];
      const id = await owner.create(t);
      const ref = await refOf(t, owner, id);
      await t.services.settings.update('messaging', {
        voice: { openai: { model: ref } },
      });
      await owner.remove(t, id);
      await assert.rejects(t.services.secrets.resolve(ref), {
        code: 'E_NOT_FOUND',
      });
    });

    for (const manual of [true, false]) {
      it(`protects a legacy ${manual ? 'manual' : 'account'} key during replacement and cleanup`, async () => {
        await using t = await createTestServices({ driver });
        const { accounts, secrets } = t.services;
        const owner = OWNERS['a provider account'];
        const id = await owner.create(t);
        const ref = await makeLegacy(t, owner.column, id);

        if (manual) {
          await t.store.run('UPDATE secrets SET kind = ?, label = ?', [
            'runner-environment',
            'my key',
          ]);
          await secrets.assertUnowned(ref);
        } else {
          await assert.rejects(secrets.assertUnowned(ref), {
            code: 'E_INVALID',
          });
        }
        await accounts.update(id, { secret: 'new' });
        const next = await refOf(t, owner, id);
        assert.equal(next === ref, !manual);
        await accounts.remove(id);
        const kept = await secrets.resolve(ref);
        assert.equal(kept, manual ? 'old' : 'new');
      });
    }

    it('keeps a secret a person added when a setting stops using it', async () => {
      await using t = await createTestServices({ driver });
      const { accounts, secrets, settings } = t.services;
      const added = await secrets.create({ kind: 'manual', value: 'sk-both' });
      const { id } = await accounts.create({
        provider: 'codex',
        label: 'work',
        authKind: 'api_key',
        secret: added.ref,
      });
      /**
       * @param {string | null} apiKey - The voice key
       * @returns {Promise<SettingsEntry>}
       */
      const save = apiKey =>
        settings.update('messaging', { voice: { openai: { apiKey } } });
      await save(added.ref);
      await save('sk-voice');
      const credential = await accounts.credential(id);
      assert.equal(credential, 'sk-both');

      await accounts.remove(id);
      const alone = await secrets.create({
        kind: 'settings.messaging',
        label: 'voice.openai.apiKey',
        value: 'sk-alone',
      });
      await save(alone.ref);
      await save(null);
      const kept = await secrets.resolve(alone.ref);
      assert.equal(kept, 'sk-alone', 'nothing uses it, but a person added it');
    });

    it('keeps a replacement provider key private after using a manual key', async () => {
      await using t = await createTestServices({ driver });
      const { accounts, secrets } = t.services;
      const added = await secrets.create({ kind: 'git-token', value: 'old' });
      const { id } = await accounts.create({
        provider: 'codex',
        label: 'work',
        authKind: 'api_key',
        secret: added.ref,
      });
      await accounts.update(id, { secret: 'new' });
      const ref = await refOf(t, OWNERS['a provider account'], id);
      assert.notEqual(ref, added.ref);
      await assert.rejects(secrets.assertUnowned(ref), { code: 'E_INVALID' });
      const original = await secrets.resolve(added.ref);
      assert.ok(original === 'old');
    });

    it('puts the accounts of a rotated key back to work', async () => {
      await using t = await createTestServices({ driver });
      const { accounts, secrets } = t.services;
      const { ref, id } = await secrets.create({ kind: 'api', value: 'old' });
      const user = await accounts.create({
        provider: 'codex',
        label: 'user',
        authKind: 'api_key',
        secret: ref,
      });
      const other = await accounts.create({
        provider: 'codex',
        label: 'other',
        authKind: 'api_key',
        secret: 'other',
      });
      for (const account of [user, other]) {
        await accounts.setError(account.id, 'invalid api key');
        await t.services.usageWindows.record({
          provider: 'codex',
          accountId: account.id,
          windows: [
            {
              kind: 'session',
              usedPercent: 100,
              resetsAt: t.clock.now() + HOUR_MS,
              windowMinutes: 300,
              observedAt: t.clock.now(),
            },
          ],
        });
      }
      await secrets.update(id, 'new');
      const usable = await accounts.candidates('codex');
      assert.deepEqual(
        usable.map(account => account.label),
        ['user']
      );
    });

    it('keeps a shared bot token when a channel changes its token', async () => {
      await using t = await createTestServices({ driver });
      const { accounts, secrets, settings } = t.services;
      const added = await secrets.create({ value: 'old' });
      const { id } = await accounts.create({
        provider: 'codex',
        label: 'work',
        authKind: 'api_key',
        secret: added.ref,
      });
      for (const botToken of [added.ref, 'new']) {
        await settings.update('messaging', {
          channels: [{ id: 'tg', platform: 'telegram', secrets: { botToken } }],
        });
      }
      const credential = await accounts.credential(id);
      assert.ok(credential === 'old');
    });

    it('keeps the secret a setting made while an account borrows it', async () => {
      await using t = await createTestServices({ driver });
      const { accounts, secrets, settings } = t.services;
      const { value } = await settings.update('messaging', {
        voice: { openai: { apiKey: 'sk-voice' } },
      });
      const ref = String(value.voice.openai.apiKey);
      const { id } = await accounts.create({
        provider: 'codex',
        label: 'work',
        authKind: 'api_key',
        secret: 'sk-work',
      });
      await t.store.run('UPDATE accounts SET secret_id = ? WHERE id = ?', [
        ref.replace('secret:', ''),
        id,
      ]);
      await settings.update('messaging', {
        voice: { openai: { apiKey: null } },
      });
      const credential = await accounts.credential(id);
      assert.equal(credential, 'sk-voice');
      await accounts.remove(id);
      await assert.rejects(secrets.resolve(ref), { code: 'E_NOT_FOUND' });
    });

    for (const secret of [null, 'new']) {
      it(`${secret ? 'enters' : 'clears'} keys that no longer decrypt one by one`, async () => {
        await using t = await createTestServices({ driver });
        const { secrets, settings } = t.services;
        /**
         * @param {string | null} apiKey - The voice key
         * @returns {Promise<SettingsEntry>}
         */
        const setVoice = apiKey =>
          settings.update('messaging', { voice: { openai: { apiKey } } });
        /**
         * @param {string | null} botToken - The channel's token
         * @returns {Promise<SettingsEntry>}
         */
        const setToken = botToken =>
          settings.update('messaging', {
            channels: [
              { id: 'tg', platform: 'telegram', secrets: { botToken } },
            ],
          });
        await setVoice('old');
        await setToken('old');
        await t.store.run('UPDATE secrets SET ciphertext = nonce');
        await setVoice(secret);
        const key = await voiceKey(t);
        assert.equal(key, secret);
        if (secret) {
          await setToken(secret);
        } else {
          await settings.update('messaging', { channels: [] });
        }
        const left = await secrets.list();
        assert.equal(left.length, secret ? 2 : 0);
      });
    }

    it('switches an account to an added secret, and back to a key of its own', async () => {
      await using t = await createTestServices({ driver });
      const { accounts, secrets } = t.services;
      const owner = OWNERS['a provider account'];
      const id = await owner.create(t);
      const first = await refOf(t, owner, id);
      const added = await secrets.create({ value: 'sk-added' });

      await accounts.update(id, { secret: added.ref });
      const shared = await accounts.credential(id);
      assert.equal(shared, 'sk-added');
      await assert.rejects(secrets.resolve(first), { code: 'E_NOT_FOUND' });

      await accounts.update(id, { secret: 'sk-own' });
      const own = await accounts.credential(id);
      const kept = await secrets.resolve(added.ref);
      assert.equal(own, 'sk-own');
      assert.equal(kept, 'sk-added');

      const git = OWNERS['a Git account'];
      const gitId = await git.create(t);
      const token = await refOf(t, git, gitId);
      await assert.rejects(accounts.update(id, { secret: token }), {
        code: 'E_INVALID',
      });
      const unchanged = await accounts.credential(id);
      assert.equal(unchanged, 'sk-own');
    });

    it('keeps every credential when a settings write fails', async () => {
      await using t = await createTestServices({ driver });
      const { secrets, settings } = t.services;
      await settings.update('messaging', {
        voice: { openai: { apiKey: 'sk-voice' } },
      });
      const before = await secrets.list();
      settings.registerValidator(() => 'refused');
      await assert.rejects(
        settings.update('messaging', {
          voice: { openai: { apiKey: 'sk-new' } },
        }),
        /refused/
      );
      const key = await voiceKey(t);
      const after = await secrets.list();
      assert.equal(key, 'sk-voice');
      assert.deepEqual(after, before);
    });

    for (const [name, owner] of Object.entries(OWNERS)) {
      it(`never passes the new credential of ${name} to an old user`, async () => {
        await using t = await createTestServices({ driver });
        const id = await owner.create(t);
        const ref = await refOf(t, owner, id);
        await borrow(t, ref);
        const before = await t.services.secrets.list();

        await assert.rejects(
          t.services.kv.transaction(async () => {
            await owner.replace(t, id, 'new');
            throw new Error('halfway');
          }),
          /halfway/
        );
        const undone = await owner.read(t, id);
        const unchanged = await t.services.secrets.list();
        assert.equal(undone, 'old');
        assert.deepEqual(unchanged, before, 'nothing half switched');

        await owner.replace(t, id, 'new');
        const own = await owner.read(t, id);
        const borrowed = await voiceKey(t);
        const next = await refOf(t, owner, id);
        assert.equal(own, 'new');
        assert.match(String(borrowed), /^(?:old|\{"password":"old"\})$/);
        assert.notEqual(next, ref);

        await owner.remove(t, id);
        const still = await voiceKey(t);
        assert.equal(still, borrowed);
        await assert.rejects(t.services.secrets.resolve(next), {
          code: 'E_NOT_FOUND',
        });
      });

      it(`keeps the credential of ${name} an old user needs when it is removed`, async () => {
        await using t = await createTestServices({ driver });
        const id = await owner.create(t);
        const ref = await refOf(t, owner, id);
        await borrow(t, ref);
        await owner.remove(t, id);
        const borrowed = await voiceKey(t);
        assert.match(String(borrowed), /old/);
      });

      it(`keeps the credential of ${name} when an account that borrowed it gets another`, async () => {
        await using t = await createTestServices({ driver });
        const { accounts } = t.services;
        const id = await owner.create(t);
        const ref = await refOf(t, owner, id);
        const borrower = await accounts.create({
          provider: 'codex',
          label: 'borrower',
          authKind: 'api_key',
          secret: 'mine',
        });
        await t.store.run('UPDATE accounts SET secret_id = ? WHERE id = ?', [
          ref.replace('secret:', ''),
          borrower.id,
        ]);
        await accounts.update(borrower.id, { secret: 'new' });
        const kept = await owner.read(t, id);
        const next = await accounts.credential(borrower.id);
        assert.equal(kept, 'old');
        assert.equal(next, 'new');
      });

      it(`changes the credential of ${name} in place when nothing shares it`, async () => {
        await using t = await createTestServices({ driver });
        const id = await owner.create(t);
        const ref = await refOf(t, owner, id);
        await owner.replace(t, id, 'new');
        const next = await refOf(t, owner, id);
        assert.equal(next, ref);
      });
    }

    for (const [name, owner] of PRIVATE_OWNERS) {
      it(`deletes only the credential from before 0.3.0 of ${name} that is removed`, async () => {
        await using t = await createTestServices({ driver });
        const { secrets } = t.services;
        const id = await owner.create(t);
        const ref = await makeLegacy(t, owner.column, id);
        const { kind, label } = await secrets.get(ref.replace('secret:', ''));
        const added = await secrets.create({ kind, label, value: 'mine' });
        await owner.remove(t, id);
        const left = await secrets.list();
        assert.deepEqual(
          left.map(secret => secret.ref),
          [added.ref]
        );
      });

      it(`keeps the credential from before 0.3.0 of ${name} that is removed while a setting uses it`, async () => {
        await using t = await createTestServices({ driver });
        const id = await owner.create(t);
        const ref = await makeLegacy(t, owner.column, id);
        await borrow(t, ref);
        await owner.remove(t, id);
        const kept = await voiceKey(t);
        assert.match(String(kept), /old/);
      });

      for (const legacy of [false, true]) {
        for (const action of /** @type {const} */ (['remove', 'replace'])) {
          it(`leaves no ${legacy ? 'credential from before 0.3.0' : 'credential'} of ${name} when another server removes its last other user (${action})`, async () => {
            await using t = await createTestServices({ driver });
            const { accounts, secrets } = t.services;
            const id = await owner.create(t);
            const ref = await (legacy
              ? makeLegacy(t, owner.column, id)
              : refOf(t, owner, id));
            const borrower = await accounts.create({
              provider: 'codex',
              label: 'borrower',
              authKind: 'cli_login',
            });
            await t.store.run(
              'UPDATE accounts SET secret_id = ? WHERE id = ?',
              [ref.replace('secret:', ''), borrower.id]
            );
            const outcome = await overlap(
              t,
              () => accounts.remove(borrower.id),
              () => owner[action](t, id, 'new')
            );
            assert.equal(outcome.status, 'fulfilled');
            if (action === 'replace') {
              await owner.remove(t, id);
            }
            const left = await secrets.list();
            assert.deepEqual(left, []);
          });
        }
      }
    }

    for (const [name, owner] of ALL_OWNERS) {
      it(`replaces or removes a credential of ${name} that no longer decrypts`, async () => {
        await using t = await createTestServices({ driver });
        const id = await owner.create(t);
        if (owner.column.startsWith('git_accounts')) {
          await t.services.git.recordAccountCheck(id, {
            check: { status: 'fail', at: 1, detail: 'refused' },
          });
        }
        await t.store.run('UPDATE secrets SET ciphertext = nonce');
        // A refresh of a gh or glab login needs the old one: sign in again.
        if (name !== 'a gh or glab login') {
          await owner.replace(t, id, 'new');
          const next = await owner.read(t, id);
          assert.equal(next, 'new');
          await t.store.run('UPDATE secrets SET ciphertext = nonce');
        }
        await owner.remove(t, id);
        const left = await t.services.secrets.list();
        assert.deepEqual(left, []);
      });

      for (const first of ['replace', 'remove']) {
        it(`leaves no credential of ${name} when one server removes it and another replaces its credential (${first} first)`, async () => {
          await using t = await createTestServices({ driver });
          const id = await owner.create(t);
          const ref = await refOf(t, owner, id);
          // The next one is then stored apart from the shared one.
          await borrow(t, ref);
          const replace = () => owner.replace(t, id, 'new');
          const remove = () => owner.remove(t, id);
          const outcome = await (first === 'replace'
            ? overlap(t, replace, remove)
            : overlap(t, remove, replace));
          assert.equal(
            outcome.status,
            first === 'replace' ? 'fulfilled' : 'rejected'
          );
          const left = await t.services.secrets.list();
          assert.deepEqual(
            left.map(secret => secret.ref),
            [ref]
          );
        });
      }
    }

    it('deletes a Git profile key from before 0.3.0 that is replaced', async () => {
      await using t = await createTestServices({ driver });
      const { git, secrets } = t.services;
      const { id } = await git.createProfile(signer('old'));
      const ref = await makeLegacy(t, 'git_profiles.secret_ref', id);
      await git.updateProfile(id, { replacement: signer('new') });
      await assert.rejects(secrets.resolve(ref), { code: 'E_NOT_FOUND' });
    });

    it('keeps a secret from before 0.3.0 that a setting stops using', async () => {
      await using t = await createTestServices({ driver });
      const { secrets } = t.services;
      const id = await OWNERS['a provider account'].create(t);
      const ref = await makeLegacy(t, 'accounts.secret_id', id);
      await borrow(t, ref);
      await t.services.accounts.remove(id);
      await t.services.settings.update('messaging', {
        voice: { openai: { apiKey: null } },
      });
      const kept = await secrets.resolve(ref);
      assert.equal(kept, 'old', 'nothing says that no person added it');
    });

    it('keeps the key of a removed Git profile an old user needs', async () => {
      await using t = await createTestServices({ driver });
      const { git } = t.services;
      const person = {
        name: 'signer',
        userName: 'Me',
        userEmail: 'me@example.com',
      };
      const create = () =>
        git.createProfile({
          ...person,
          signing: 'ssh',
          publicKey: 'ssh-ed25519 AAAA',
          secret: 'old',
        });
      const replaced = await create();
      await borrow(t, replaced.secretRef);
      await git.updateProfile(replaced.id, {
        replacement: { ...person, signing: 'none' },
      });
      const key = await voiceKey(t);
      assert.equal(key, 'old');
      await git.removeProfile(replaced.id);

      const removed = await create();
      await borrow(t, removed.secretRef);
      await git.removeProfile(removed.id);
      const kept = await voiceKey(t);
      assert.equal(kept, 'old');
    });

    it('refuses to remove a Git account a runner pool uses', async () => {
      await using t = await createTestServices({ driver });
      const { git, nodes, runners } = t.services;
      const id = await OWNERS['a Git account'].create(t);
      await nodes.register({
        id: 'n1',
        name: 'box',
        role: 'standalone',
        version: '1',
      });
      const { name } = await runners.addPool({
        node: 'n1',
        kind: 'claude',
        instances: 1,
      });
      await t.store.run(
        "UPDATE runner_pools SET kind = 'github', options = ?",
        [JSON.stringify({ account: id })]
      );
      await assert.rejects(git.removeAccount(id), {
        code: 'E_CONFLICT',
        message: new RegExp(`used by runner pool\\(s\\) ${name}`),
      });
    });

    it('refuses a stale CLI refresh after a shared login switched', async () => {
      await using t = await createTestServices({ driver });
      const { git } = t.services;
      const owner = OWNERS['a gh or glab login'];
      const id = await owner.create(t);
      const stale = await git.getAccount(id);
      await borrow(t, stale.secretRef);
      await owner.replace(t, id, 'new');
      await assert.rejects(
        git.refreshCliSecret(stale, 'old', { next: 'stale', expiresAt: null }),
        { code: 'E_CONFLICT' }
      );
      const current = await owner.read(t, id);
      assert.equal(current, 'new');
    });

    it('takes a secret a person added, whatever its category', async () => {
      await using t = await createTestServices({ driver });
      const { accounts, git, secrets } = t.services;
      /**
       * @param {string} secret - The reference
       * @param {string} [label] - The account's label
       * @returns {Promise<Account>}
       */
      const use = (secret, label = secret) =>
        accounts.create({
          provider: 'codex',
          label,
          authKind: 'api_key',
          secret,
        });
      for (const kind of [
        'git-token',
        'file-remote',
        'account.api_key',
        'settings.messaging',
      ]) {
        const added = await secrets.create({ kind, value: 'sk-added' });
        await use(added.ref);
        await use(added.ref, `${kind} again`);
      }
      const named = await secrets.create({
        kind: 'runner-environment',
        label: 'my key',
        value: 'sk-added',
      });
      await use(named.ref);

      const { id, secretRef } = await git.createAccount({
        label: 'lab',
        host: 'gitlab.example.com',
        hostType: 'gitlab',
        method: 'token',
        secret: 'glpat-stored',
      });
      const refused = { code: 'E_INVALID', message: /belongs to git account/ };
      await assert.rejects(use(String(secretRef)), refused);
      await borrow(t, secretRef);
      await git.removeAccount(id);
      await assert.rejects(
        use(String(secretRef)),
        refused,
        'its token still goes nowhere else'
      );
    });

    it('goes by the record that uses a secret, not by its label', async () => {
      await using t = await createTestServices({ driver });
      const { accounts, secrets } = t.services;
      const owner = OWNERS['a Git account'];
      const id = await owner.create(t);
      const ref = await refOf(t, owner, id);
      await t.store.run("UPDATE secrets SET kind = 'manual', label = ''");
      await assert.rejects(
        accounts.create({
          provider: 'codex',
          label: 'work',
          authKind: 'api_key',
          secret: ref,
        }),
        { code: 'E_INVALID', message: /belongs to manual/ }
      );
      const all = await secrets.list();
      assert.equal(all.length, 1);
    });
  });
}
