import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { expectJson, startTestDaemon } from '#test/daemon.mjs';
import {
  createFakeRemote,
  FAKE_HOST_KEY,
  FAKE_PASSWORD,
  FAKE_PRIVATE_KEY,
} from '#test/remote.mjs';
import { tempDirectory } from '#test/temp.mjs';
import { acknowledge } from '#test/terms.mjs';

import { fingerprintOf } from '../credentials.mjs';
import { createSourcesModule } from '../index.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

/** @type {TestDaemon} */
let d;
/** @type {Awaited<ReturnType<typeof createFakeRemote>>} */
let server;

before(async () => {
  server = await createFakeRemote();
  await mkdir(join(server.dir, 'www'));
  await writeFile(join(server.dir, 'www', 'index.html'), 'hello\n');
  d = await startTestDaemon({
    modules: [
      createSourcesModule({ tools: server.tools, intervalMs: 3_600_000 }),
    ],
  });
});
after(async () => {
  await d.stop();
  await server[Symbol.asyncDispose]();
});

describe('project sources API', () => {
  it('adds a remote, pins its key, imports a folder and pulls it', async () => {
    const review = await acknowledge(d, 'sftp');
    const created = await d.adminFetch('/api/v1/sources/remotes', {
      method: 'POST',
      body: {
        ...review,
        name: 'web',
        kind: 'sftp',
        host: 'files.example',
        user: 'deploy',
        privateKey: FAKE_PRIVATE_KEY,
      },
    });
    const remote = await expectJson(created, 201);
    assert.doesNotMatch(JSON.stringify(remote), /PRIVATE KEY/);
    const audit = await d.services.audit.list({
      action: 'source.remote.create',
    });
    assert.doesNotMatch(JSON.stringify(audit), /PRIVATE KEY/);

    const unpinned = await d.adminFetch('/api/v1/sources/remotes/web/test', {
      method: 'POST',
      body: {},
    });
    const failed = await expectJson(unpinned, 200);
    assert.equal(failed.ok, false);
    assert.match(failed.error, /pin the host key/);

    const scanned = await d.adminFetch('/api/v1/sources/remotes/web/scan', {
      method: 'POST',
      body: {},
    });
    const scan = await expectJson(scanned, 200);
    const fingerprint = fingerprintOf(String(FAKE_HOST_KEY.split(' ')[1]));
    assert.equal(scan.keys[0].fingerprint, fingerprint);
    assert.equal(scan.pinned, null);
    const pinned = await d.adminFetch('/api/v1/sources/remotes/web/pin', {
      method: 'POST',
      body: { fingerprint },
    });
    const pinnedBody = await expectJson(pinned, 200);
    assert.equal(pinnedBody.hostKey.fingerprint, fingerprint);

    const browsed = await d.adminFetch(
      '/api/v1/sources/remotes/web/browse?path=www',
      {}
    );
    const listing = await expectJson(browsed, 200);
    assert.deepEqual(listing.entries, [
      { name: 'index.html', type: 'file', size: 6 },
    ]);

    const project = await d.adminFetch('/api/v1/projects', {
      method: 'POST',
      body: { name: 'site', sourceKind: 'sftp', remote: 'web', source: 'www' },
    });
    await expectJson(project, 201);
    const unpulled = await d.adminFetch('/api/v1/projects/site/snapshot', {});
    const none = await expectJson(unpulled, 200);
    assert.equal(none.snapshot, null);
    const pulled = await d.adminFetch('/api/v1/projects/site/pull', {
      method: 'POST',
      body: {},
    });
    const pull = await expectJson(pulled, 200);
    assert.equal(pull.snapshot.files, 1);
    assert.equal(pull.snapshot.changed, true);

    const listed = await d.adminFetch('/api/v1/sources/remotes', {});
    const remotes = await expectJson(listed, 200);
    assert.deepEqual(remotes.remotes[0].usedBy, ['site']);
    const removing = await d.adminFetch('/api/v1/sources/remotes/web', {
      method: 'DELETE',
    });
    const refused = await expectJson(removing, 409);
    assert.match(refused.error.message, /used by site/);

    const writes = await d.adminFetch(
      '/api/v1/sources/writes?project=site',
      {}
    );
    const none2 = await expectJson(writes, 200);
    assert.deepEqual(none2.writes, []);
  });

  it('never sends a stored password to a new host', async () => {
    const path = '/api/v1/sources/remotes/nas';
    const review = await acknowledge(d, 'smb');
    const created = await d.adminFetch('/api/v1/sources/remotes', {
      method: 'POST',
      body: {
        ...review,
        name: 'nas',
        kind: 'smb',
        host: 'nas.example',
        share: 'docs',
        user: 'me',
        password: FAKE_PASSWORD,
      },
    });
    await expectJson(created, 201);

    /**
     * Tests the remote with its stored password.
     *
     * @returns {Promise<string | undefined>} The share smbclient logged in to
     */
    const loginAt = async () => {
      const tested = await d.adminFetch(`${path}/test`, {
        method: 'POST',
        body: {},
      });
      const outcome = await expectJson(tested, 200);
      assert.equal(outcome.ok, true, outcome.error);
      const calls = await server.calls();
      return calls.at(-1)?.args[0];
    };

    const moving = await d.adminFetch(path, {
      method: 'PATCH',
      body: { host: 'other.example' },
    });
    const usedAfterRefusal = await loginAt();
    assert.equal(usedAfterRefusal, '//nas.example/docs');
    const refused = await expectJson(moving, 400);
    assert.match(refused.error.message, /enter its password again/);

    const moved = await d.adminFetch(path, {
      method: 'PATCH',
      body: { host: 'other.example', password: FAKE_PASSWORD },
    });
    await expectJson(moved, 200);
    const usedAfterMove = await loginAt();
    assert.equal(usedAfterMove, '//other.example/docs');
  });

  it('refuses a pull of a project that is not a file project', async () => {
    await using folder = await tempDirectory('project-');
    const added = await d.adminFetch('/api/v1/projects', {
      method: 'POST',
      body: { name: 'local', sourceKind: 'path', source: folder.path },
    });
    await expectJson(added, 201);
    const pulled = await d.adminFetch('/api/v1/projects/local/pull', {
      method: 'POST',
      body: {},
    });
    const refused = await expectJson(pulled, 400);
    assert.match(refused.error.message, /not a file project/);
  });
});
