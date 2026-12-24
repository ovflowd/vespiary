import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { FAKE_PRIVATE_KEY } from '#test/remote.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

const KEY = {
  type: 'ssh-ed25519',
  key: 'AAAAC3NzaC1lZDI1NTE5AAAAIHVl',
  fingerprint: 'SHA256:abc',
};

for (const driver of DRIVERS) {
  describe(`file remotes and file projects (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof createTestServices>>} */
    let t;
    beforeEach(async () => {
      t = await createTestServices({ driver });
    });
    afterEach(() => t.cleanup());

    it('keeps the credential in the secrets store and out of every view', async () => {
      const remote = await t.services.fileRemotes.create({
        name: 'web',
        kind: 'sftp',
        host: 'files.example',
        user: 'deploy',
        root: '/srv/www',
        privateKey: FAKE_PRIVATE_KEY,
      });
      assert.equal(remote.auth, 'key');
      assert.equal(remote.hasSecret, true);
      assert.equal(remote.hostKey, null);
      assert.doesNotMatch(JSON.stringify(remote), /PRIVATE KEY/);
      const before = await t.services.fileRemotes.getWithCredentials('web');
      assert.deepEqual(before, {
        remote,
        credentials: { privateKey: FAKE_PRIVATE_KEY },
      });

      const pinned = await t.services.fileRemotes.pin('web', {
        key: KEY,
        by: 'admin',
      });
      assert.equal(pinned.hostKey?.fingerprint, 'SHA256:abc');
      assert.equal(pinned.hostKey?.pinnedBy, 'admin');

      const moved = await t.services.fileRemotes.update('web', {
        host: 'other.example',
        password: 'pw',
      });
      assert.equal(moved.hostKey, null, 'a new host drops the old pin');
      assert.equal(moved.auth, 'password');
      const after = await t.services.fileRemotes.getWithCredentials('web');
      assert.deepEqual(after.credentials, { password: 'pw' });
      assert.ok(t.eventsOf('source.updated').length >= 3);
    });

    it('keeps a stored credential with the server it was entered for', async () => {
      const { fileRemotes } = t.services;
      await fileRemotes.create({
        name: 'web',
        kind: 'sftp',
        host: 'files.example',
        user: 'deploy',
        privateKey: FAKE_PRIVATE_KEY,
      });
      await fileRemotes.pin('web', { key: KEY, by: 'admin' });
      const before = await fileRemotes.get('web');
      for (const patch of [{ host: 'other.example' }, { port: 2222 }]) {
        await assert.rejects(fileRemotes.update('web', patch), {
          code: 'E_INVALID',
          message:
            'file remote web: enter its private key or password again to use it with a new host or port',
        });
      }
      const after = await fileRemotes.get('web');
      assert.deepEqual(after, before);

      const same = await fileRemotes.update('web', {
        host: 'files.example',
        port: 22,
        user: 'other',
        root: '/srv',
        labels: ['nas'],
      });
      assert.equal(same.user, 'other');
      assert.equal(same.hostKey?.fingerprint, KEY.fingerprint);

      await fileRemotes.create({
        name: 'nas',
        kind: 'smb',
        host: 'nas.example',
        user: 'me',
        share: 'docs',
        password: 'p',
      });
      await assert.rejects(
        fileRemotes.update('nas', { host: 'other.example' }),
        /enter its password again to use it with a new host or port$/
      );
      await assert.rejects(
        fileRemotes.update('nas', { port: 22 }),
        /enter its password again/
      );
      const share = await fileRemotes.update('nas', {
        port: 445,
        share: 'music',
      });
      assert.equal(share.share, 'music');
    });

    it('validates kinds, hosts, credentials and names', async () => {
      await assert.rejects(
        t.services.fileRemotes.create({
          name: 'nas',
          kind: 'smb',
          host: 'nas',
          user: 'me',
          share: 'docs',
          privateKey: FAKE_PRIVATE_KEY,
        }),
        /takes a password/
      );
      await assert.rejects(
        t.services.fileRemotes.create({
          name: 'x',
          kind: 'sftp',
          host: '-oProxyCommand=evil',
          user: 'me',
          password: 'p',
        }),
        /not a host/
      );
      await assert.rejects(
        t.services.fileRemotes.create({
          name: 'x',
          kind: 'scp',
          host: 'h',
          user: 'me',
        }),
        /needs a private key or a password/
      );
      await assert.rejects(
        t.services.fileRemotes.create({
          name: 'x',
          kind: 'sftp',
          host: 'h',
          user: 'me',
          root: '/srv/../etc',
          password: 'p',
        }),
        /not a safe folder/
      );
      const nas = await t.services.fileRemotes.create({
        name: 'nas',
        kind: 'smb',
        host: 'nas.lan',
        user: 'me',
        share: 'docs',
        password: 'p',
      });
      assert.equal(nas.protection, 'encrypt');
      await assert.rejects(
        t.services.fileRemotes.pin('nas', { key: KEY, by: null }),
        /no SSH host key/
      );
    });

    it('creates file projects on a remote of their kind and keeps them from pushing', async () => {
      await t.services.fileRemotes.create({
        name: 'web',
        kind: 'sftp',
        host: 'files.example',
        user: 'deploy',
        password: 'p',
      });
      const project = await t.services.projects.create({
        name: 'site',
        sourceKind: 'sftp',
        remote: 'web',
        source: 'public',
        sync: { maxAgeMin: 0, exclude: ['cache'] },
      });
      assert.equal(project.sourceKind, 'sftp');
      assert.ok(project.remoteId);
      assert.deepEqual(project.sync, { maxAgeMin: 0, exclude: ['cache'] });

      await assert.rejects(
        t.services.projects.create({
          name: 'other',
          sourceKind: 'smb',
          remote: 'web',
          source: '.',
        }),
        /is sftp, not smb/
      );
      await assert.rejects(
        t.services.projects.create({
          name: 'other',
          sourceKind: 'sftp',
          remote: 'web',
          source: '../up',
        }),
        /relative folder/
      );
      await assert.rejects(
        t.services.projects.create({
          name: 'other',
          sourceKind: 'sftp',
          remote: 'web',
          source: '.',
          pushBranches: true,
        }),
        /does not push/
      );
      await assert.rejects(
        t.services.projects.update('site', { pushBranches: true }),
        /does not push/
      );
      const updated = await t.services.projects.update('site', {
        sync: { maxAgeMin: 10 },
      });
      assert.deepEqual(updated.sync, { maxAgeMin: 10 });

      await assert.rejects(t.services.fileRemotes.remove('web'), {
        code: 'E_CONFLICT',
        message: /used by site/,
      });
      await t.services.projects.remove(project.id);
      await t.services.fileRemotes.remove('web');
      const left = await t.services.fileRemotes.list();
      assert.deepEqual(left, []);
    });

    it('moves writes through their states once', async () => {
      const remote = await t.services.fileRemotes.create({
        name: 'web',
        kind: 'sftp',
        host: 'h',
        user: 'u',
        password: 'p',
      });
      const project = await t.services.projects.create({
        name: 'site',
        sourceKind: 'sftp',
        remote: 'web',
        source: '.',
      });
      const write = await t.services.sourceWrites.create({
        projectId: project.id,
        remoteId: remote.id,
        jobId: 'j1',
        nodeId: t.nodeId,
        approvalId: 'a1',
        baseCommit: 'b',
        headCommit: 'h',
        target: {},
        changes: [{ path: 'a', action: 'add' }],
        skipped: [],
      });
      assert.equal(write.state, 'pending');
      const applying = await t.services.sourceWrites.transition(write.id, {
        from: ['pending'],
        to: 'applying',
      });
      assert.equal(applying.state, 'applying');
      await assert.rejects(
        t.services.sourceWrites.transition(write.id, {
          from: ['pending'],
          to: 'applying',
        }),
        { code: 'E_CONFLICT' }
      );
      const done = await t.services.sourceWrites.transition(write.id, {
        from: ['applying'],
        to: 'conflict',
        conflicts: ['a'],
      });
      assert.deepEqual(done.conflicts, ['a']);
      const listed = await t.services.sourceWrites.list({
        projectId: project.id,
        states: ['conflict'],
      });
      assert.equal(listed.length, 1);
    });
  });
}
