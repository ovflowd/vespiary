import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { publicView } from '#services/git.mjs';
import { createTestServices } from '#test/services.mjs';

const SSH_KEY =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOsQWzXhKpH/2u1ZwxsVuEGKAB3epAsGI7y8VsOQxlUI test';

describe('git service', () => {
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
