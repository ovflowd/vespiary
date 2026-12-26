import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { hostName, publicView } from '#services/git.mjs';
import { git as runGit } from '#test/executor.mjs';
import { createTestServices } from '#test/services.mjs';

/** @import { GitAccountRecord } from '#git/types.d.ts' */

const SSH_KEY =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOsQWzXhKpH/2u1ZwxsVuEGKAB3epAsGI7y8VsOQxlUI test';

describe('git service', () => {
  it('rejects option-like hosts and out-of-range ports', () => {
    for (const host of ['-git.example', '--help', 'git.example:65536']) {
      assert.equal(hostName.safeParse(host).success, false);
    }
    assert.equal(
      hostName.parse('Git-host.example:65535'),
      'git-host.example:65535'
    );
  });

  it('keeps account secrets encrypted and out of the public view', async () => {
    await using t = await createTestServices();
    const { git, secrets } = t.services;
    const account = await git.createAccount({
      label: 'work',
      host: 'GitHub.com',
      hostType: 'github',
      method: 'token',
      secret: 'github_pat_secret',
      isDefault: true,
    });
    assert.equal(account.host, 'github.com');
    assert.equal(account.hasSecret, true);
    const view = publicView(account);
    assert.equal('secretRef' in view, false);
    assert.doesNotMatch(JSON.stringify(view), /github_pat_secret/);
    const stored = await secrets.resolve(account.secretRef);
    assert.equal(stored, 'github_pat_secret');
    assert.equal(t.eventsOf('git.updated').length, 1);

    const updated = await git.updateAccount('work', { secret: 'rotated' });
    assert.equal(updated.secretRef, account.secretRef);
    const stored2 = await secrets.resolve(account.secretRef);
    assert.equal(stored2, 'rotated');
  });

  it('probes SSH access without publishing any refs', async () => {
    await using t = await createTestServices();
    const remote = join(t.paths.home, 'remote.git');
    runGit(t.paths.home, ['init', '--quiet', '--bare', remote]);
    const ssh = join(t.paths.home, 'ssh');
    await writeFile(
      ssh,
      '#!/bin/sh\nexec git-receive-pack "$(dirname "$0")/remote.git"\n',
      { mode: 0o700 }
    );
    const old = process.env.GIT_SSH_COMMAND;
    process.env.GIT_SSH_COMMAND = ssh;
    try {
      const project = await t.services.projects.create({
        name: 'remote',
        sourceKind: 'git',
        source: 'git@forge.example:org/site.git',
        autoPush: true,
      });
      assert.equal(project.pushBranches, true);
      assert.equal(runGit(remote, ['for-each-ref']), '');
    } finally {
      if (old === undefined) {
        delete process.env.GIT_SSH_COMMAND;
      } else {
        process.env.GIT_SSH_COMMAND = old;
      }
    }
  });

  it('uses the host account for automatic push defaults and respects a denied repository', async () => {
    await using t = await createTestServices();
    const { git, projects } = t.services;
    const account = await git.createAccount({
      label: 'work',
      host: 'github.com',
      hostType: 'github',
      method: 'token',
      secret: 'test',
      isDefault: true,
    });
    await git.recordAccountCheck(account.id, {
      check: {
        status: 'ok',
        missing: [],
        at: t.clock.now(),
        detail: 'checked',
        repos: [
          { repo: 'me/site', ok: true, canWrite: true, detail: 'can push' },
          { repo: 'me/library', ok: false, detail: 'read only' },
        ],
      },
    });
    const site = await projects.create({
      sourceKind: 'git',
      name: 'site',
      source: 'git@github.com:me/site.git',
      autoPush: true,
    });
    const library = await projects.create({
      sourceKind: 'git',
      name: 'library',
      source: 'https://github.com/me/library.git',
      autoPush: true,
    });
    assert.equal(site.pushBranches, true);
    assert.equal(library.pushBranches, false);
  });

  it('keeps one default account per host and one default profile', async () => {
    await using t = await createTestServices();
    const { git } = t.services;
    const base = /** @type {const} */ ({
      host: 'github.com',
      hostType: 'github',
      method: 'token',
      secret: 'x',
    });
    await git.createAccount({ ...base, label: 'a', isDefault: true });
    await git.createAccount({ ...base, label: 'b', isDefault: true });
    await git.createAccount({
      ...base,
      label: 'c',
      host: 'gitlab.com',
      hostType: 'gitlab',
      isDefault: true,
    });
    const accounts = await git.listAccounts();
    const defaults = accounts.filter(account => account.isDefault);
    assert.deepEqual(defaults.map(account => account.label).toSorted(), [
      'b',
      'c',
    ]);
    const fallbackAccount = await git.defaultAccount('github.com');
    assert.equal(fallbackAccount?.label, 'b');

    const profile = { userName: 'Me', userEmail: 'me@example.com' };
    await git.createProfile({ ...profile, name: 'one', isDefault: true });
    const two = await git.createProfile({
      ...profile,
      name: 'two',
      hosts: ['gitlab.com'],
    });
    await git.updateProfile(two.id, { isDefault: true });
    const listed = await git.listProfiles();
    assert.deepEqual(
      listed.filter(item => item.isDefault).map(item => item.name),
      ['two']
    );
    const fallbackProfile = await git.defaultProfile('gitlab.com');
    assert.equal(fallbackProfile?.from, 'host-default');
    const fallbackProfile2 = await git.defaultProfile('github.com');
    assert.equal(fallbackProfile2?.profile.name, 'two');
  });

  it('rejects a stale signing replacement even within the same clock tick', async () => {
    await using t = await createTestServices();
    const { git, secrets } = t.services;
    const identity = {
      name: 'race',
      userName: 'Me',
      userEmail: 'me@example.com',
    };
    const original = await git.createProfile(identity);
    const signed = await git.updateProfile(original.id, {
      expectedUpdatedAt: original.updatedAt,
      replacement: {
        ...identity,
        signing: 'ssh',
        publicKey: SSH_KEY,
        secret: 'held',
      },
    });
    assert.ok(signed.updatedAt > original.updatedAt);
    await assert.rejects(
      git.updateProfile(original.id, {
        expectedUpdatedAt: original.updatedAt,
        replacement: { ...identity, signing: 'none' },
      }),
      { code: 'E_CONFLICT' }
    );
    const latest = await git.getProfile(original.id);
    assert.deepEqual(latest, signed);
    const held = await secrets.resolve(latest.secretRef);
    assert.equal(held, 'held');
    assert.equal(t.eventsOf('git.updated').length, 2);
  });

  it('validates profiles and refuses removals still in use', async () => {
    await using t = await createTestServices();
    const { git, projects } = t.services;
    await assert.rejects(
      git.createProfile({
        name: 'x',
        userName: 'Me',
        userEmail: 'me@example.com',
        signing: 'ssh',
      }),
      /need a key/
    );
    await assert.rejects(
      git.createProfile({
        name: 'x',
        userName: 'Me',
        userEmail: 'not-an-email',
      }),
      { code: 'E_INVALID' }
    );
    const signer = await git.createProfile({
      name: 'signer',
      userName: 'Me',
      userEmail: 'me@example.com',
      signing: 'signer',
      publicKey: SSH_KEY,
    });
    const account = await git.createAccount({
      label: 'deploy',
      host: 'github.com',
      hostType: 'github',
      method: 'ssh',
      secret: 'PRIVATE',
      publicKey: SSH_KEY,
    });
    const project = await projects.create({
      name: 'web',
      sourceKind: 'git',
      source: 'git@github.com:o/web.git',
    });
    await git.setMapping(project.id, {
      accountId: 'deploy',
      profileId: signer.id,
      tools: false,
    });
    await assert.rejects(git.removeAccount(account.id), { code: 'E_CONFLICT' });
    await assert.rejects(git.removeProfile(signer.id), { code: 'E_CONFLICT' });
    await git.removeMapping(project.id);
    await git.removeAccount(account.id);
    await git.removeProfile(signer.id);
    const accounts2 = await git.listAccounts();
    assert.deepEqual(accounts2, []);
    await assert.rejects(git.removeMapping(project.id), {
      code: 'E_NOT_FOUND',
    });
    await assert.rejects(t.services.secrets.resolve(account.secretRef), {
      code: 'E_NOT_FOUND',
    });
  });

  it('records checks and expiry', async () => {
    await using t = await createTestServices();
    const { git } = t.services;
    const account = await git.createAccount({
      label: 'a',
      host: 'gitea.example.com',
      hostType: 'gitea',
      method: 'token',
      secret: 'x',
    });
    await git.recordAccountCheck(account.id, {
      check: { status: 'ok', at: 1, detail: 'fine' },
      expiresAt: 42,
    });
    const read = await git.getAccount(account.id);
    assert.equal(read.lastCheck?.detail, 'fine');
    assert.equal(read.expiresAt, 42);
    const updated = await git.updateAccount(account.id, { secret: 'y' });
    assert.equal(updated.lastCheck, null);
  });

  it('refuses the label of another account', async () => {
    await using t = await createTestServices();
    const { git } = t.services;
    const [a] = await Promise.all(
      ['a', 'b'].map(label =>
        git.createAccount({
          label,
          host: 'gitea.example.com',
          hostType: 'gitea',
          method: 'token',
          secret: 'x',
        })
      )
    );
    await assert.rejects(git.updateAccount(a.id, { label: 'b' }), {
      code: 'E_CONFLICT',
      message: 'git account b already exists',
    });
    const same = await git.updateAccount(a.id, { label: 'a', isDefault: true });
    assert.equal(same.isDefault, true);
  });

  it('keeps a stored credential with the API URL it was entered for', async () => {
    await using t = await createTestServices();
    const { git, secrets } = t.services;
    const check = { status: /** @type {const} */ ('ok'), at: 1, detail: 'ok' };
    const apiUrl = 'https://new.example.net/api/v4';
    const { id, secretRef } = await git.createAccount({
      label: 'lab',
      host: 'gitlab.example.com',
      hostType: 'gitlab',
      method: 'token',
      secret: 'old',
    });
    await git.recordAccountCheck(id, { check });
    await assert.rejects(git.updateAccount(id, { apiUrl, label: 'moved' }), {
      code: 'E_INVALID',
      message:
        'git account lab: enter its token or key again to use it with a new API URL, or add another account for that URL',
    });
    for (const same of [
      null,
      'https://gitlab.example.com/api/v4',
      'https://gitlab.example.com/api/v4/',
      null,
    ]) {
      const kept = await git.updateAccount(id, { apiUrl: same });
      assert.equal(kept.apiUrl, same);
      assert.equal(kept.lastCheck?.status, 'ok', 'it still goes to that URL');
    }

    const renamed = await git.updateAccount(id, { username: 'bot' });
    assert.equal(renamed.lastCheck, null, 'the check was for another user');

    await git.recordAccountCheck(id, { check });
    const moved = await git.updateAccount(id, { apiUrl, secret: 'new' });
    assert.equal(moved.apiUrl, apiUrl);
    assert.equal(moved.lastCheck, null);
    const secret = await secrets.resolve(secretRef);
    assert.equal(secret, 'new');
    await assert.rejects(
      git.updateAccount(id, { apiUrl: null }),
      /enter its token or key again/,
      'the default API URL is another one too'
    );
  });

  it('leaves the API URL of a managed connection to Edit permissions', async () => {
    await using t = await createTestServices();
    const { git } = t.services;
    const { id } = await git.createAccount(
      {
        label: 'managed',
        host: 'github.com',
        hostType: 'github',
        method: 'token',
        secret: 'x',
      },
      {
        auth: 'classic',
        baseUrl: 'https://github.com',
        selection: { code: 'write' },
        needs: {},
        requestedAt: null,
        inspection: {
          login: 'bot',
          grants: [],
          scopes: ['repo'],
          expiresAt: null,
          verifiedAt: 1,
          organizations: null,
          repositories: 1,
        },
      }
    );
    const apiUrl = 'https://new.example.net/api/v3';
    for (const patch of [{ apiUrl }, { apiUrl, secret: 'y' }]) {
      await assert.rejects(git.updateAccount(id, patch), {
        code: 'E_CONFLICT',
        message: /Use Edit permissions/,
      });
    }

    await git.recordAccountCheck(id, {
      check: { status: 'fail', at: 1, detail: 'HTTP 401' },
    });
    const renamed = await git.updateAccount(id, { username: 'other' });
    assert.equal(
      renamed.lastCheck?.status,
      'fail',
      'without a check it would count as working'
    );
  });

  it('says a deleted credential is missing, and takes it again', async () => {
    await using t = await createTestServices();
    const { git, secrets } = t.services;
    /**
     * @param {'token'|'oauth'|'cli'} method - How the account signs in
     * @returns {Promise<GitAccountRecord>}
     */
    const broken = async method => {
      const account = await git.createAccount({
        label: `my-${method}`,
        host: 'gitlab.example.com',
        hostType: 'gitlab',
        method,
        secret: 'old',
      });
      await git.recordAccountCheck(account.id, {
        check: { status: 'ok', at: 1, detail: 'fine' },
      });
      await secrets.remove(String(account.secretRef).replace('secret:', ''));
      return account;
    };
    const token = await broken('token');
    const oauth = await broken('oauth');
    const cli = await broken('cli');
    const listed = await git.listAccounts();
    assert.equal(listed.length, 3, 'one missing secret breaks no list');
    for (const [read, how] of /** @type {const} */ ([
      [
        () => git.secretSnapshot(token),
        'enter it again (API: secret, CLI: vespiary git accounts set my-token --secret -)',
      ],
      [
        () => git.secretSnapshot(oauth),
        'sign in again (CLI: vespiary integrations login git:my-oauth)',
      ],
      [
        () => git.oauthSnapshot(oauth),
        'sign in again (CLI: vespiary integrations login git:my-oauth)',
      ],
      [
        () => git.secretSnapshot(cli),
        'sign in to another account (CLI: vespiary git accounts add <label> --cli-login)',
      ],
    ])) {
      await assert.rejects(read(), error => {
        const { code, message } = /** @type {any} */ (error);
        assert.equal(code, 'E_INVALID');
        assert.match(
          message,
          /^git account my-\w+: its credential is missing, /
        );
        assert.ok(message.endsWith(how), message);
        return true;
      });
    }

    for (const { id } of [token, oauth]) {
      const entered = await git.updateAccount(id, { secret: 'new' });
      const secret = await git.secretSnapshot(entered);
      assert.equal(secret, 'new');
    }
    const stored = await secrets.list();
    assert.deepEqual(
      stored.map(({ kind, label }) => [kind, label]),
      [
        ['git-token', 'git account my-token'],
        ['git-oauth', 'git account my-oauth'],
      ]
    );
  });

  it('forgets when a replaced token expired, and sends a sign-in to a new account for a new URL', async () => {
    await using t = await createTestServices();
    const { git } = t.services;
    const { id } = await git.createAccount({
      label: 'signin',
      host: 'gitlab.example.com',
      hostType: 'gitlab',
      method: 'oauth',
      clientId: 'c',
      secret: JSON.stringify({ accessToken: 'a', refreshToken: 'r' }),
      expiresAt: 42,
    });
    await assert.rejects(
      git.updateAccount(id, { apiUrl: 'https://new.example.net/api/v4' }),
      {
        code: 'E_INVALID',
        message: /git account signin: .* sign in to another account/,
      }
    );
    const pasted = await git.updateAccount(id, { secret: 'glpat-pasted' });
    assert.equal(pasted.expiresAt, null);
    const dated = await git.updateAccount(id, { secret: 'b', expiresAt: 99 });
    assert.equal(dated.expiresAt, 99);
  });

  it('changes the API URL of an SSH account, whose key never goes there', async () => {
    await using t = await createTestServices();
    const { git } = t.services;
    const { id } = await git.createAccount({
      label: 'deploy',
      host: 'gitlab.example.com',
      hostType: 'gitlab',
      method: 'ssh',
      publicKey: SSH_KEY,
      secret: 'generated',
    });
    await git.recordAccountCheck(id, {
      check: { status: 'ok', at: 1, detail: 'ok' },
    });
    const apiUrl = 'https://gitlab.example.com:8443/api/v4';
    const updated = await git.updateAccount(id, { apiUrl });
    assert.equal(updated.apiUrl, apiUrl);
    assert.equal(updated.lastCheck, null, 'the check was for the old URL');
  });

  it('forgets the listing of an account whose credential changes or that goes', async () => {
    await using t = await createTestServices();
    const { git, integrationCache } = t.services;
    const account = await git.createAccount({
      label: 'work',
      host: 'github.com',
      hostType: 'github',
      method: 'token',
      secret: 'old',
    });
    await integrationCache.put(account.id, 'repos', { body: ['octo/site'] });

    await git.updateAccount('work', { label: 'renamed' });
    const kept = await integrationCache.get(account.id, 'repos');
    assert.deepEqual(kept?.body, ['octo/site'], 'a new label lists the same');

    await git.updateAccount('renamed', { secret: 'new' });
    const rotated = await integrationCache.get(account.id, 'repos');
    assert.equal(rotated, null);

    await integrationCache.put(account.id, 'repos', { body: ['octo/site'] });
    await git.removeAccount('renamed');
    const removed = await integrationCache.get(account.id, 'repos');
    assert.equal(removed, null);
  });
});

it('keeps automatic pushing off for ambiguous, stale or incomplete write checks', async () => {
  await using t = await createTestServices();
  const { git, projects } = t.services;
  const base = {
    host: 'github.com',
    hostType: /** @type {const} */ ('github'),
    method: /** @type {const} */ ('token'),
    secret: 'test',
  };
  const account = await git.createAccount({
    ...base,
    label: 'one',
    isDefault: true,
  });
  const input = {
    sourceKind: /** @type {const} */ ('git'),
    source: 'https://github.com/me/site.git',
    autoPush: /** @type {const} */ (true),
  };
  const check = {
    status: /** @type {const} */ ('ok'),
    at: t.clock.now(),
    detail: 'checked',
    missing: [],
    repos: [{ repo: 'me/site', ok: true, canWrite: true, detail: 'can push' }],
  };
  for (const [name, patch] of Object.entries({
    stale: { at: check.at - 3600000 },
    scope: { missing: ['repo'] },
    installed: { repos: [{ repo: 'me/site', ok: true, detail: 'installed' }] },
  })) {
    await git.recordAccountCheck(account.id, { check: { ...check, ...patch } });
    const project = await projects.create({ ...input, name });
    assert.equal(project.pushBranches, false);
  }
  const app = await git.createAccount({
    ...base,
    method: 'github-app',
    label: 'app',
    appId: '42',
  });
  await git.recordAccountCheck(app.id, {
    check: {
      ...check,
      scopes: ['contents:read'],
      missing: ['Contents: read and write'],
      repos: [{ repo: 'me/site', ok: true, detail: 'installed' }],
    },
  });
  const readOnly = await projects.create({
    ...input,
    name: 'read-only-app',
    autoPush: app.id,
  });
  assert.equal(readOnly.pushBranches, false);
  const other = await git.createAccount({ ...base, label: 'two' });
  await git.recordAccountCheck(account.id, { check });
  await git.recordAccountCheck(other.id, { check });
  const project = await projects.create({ ...input, name: 'ambiguous' });
  assert.equal(project.pushBranches, false);
});
