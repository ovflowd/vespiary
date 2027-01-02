import assert from 'node:assert/strict';
import {
  mkdir,
  readdir,
  rm,
  rmdir,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, it, mock } from 'node:test';

import { DAY_MS, HOUR_MS } from '#core/constants.mjs';
import { pathExists } from '#core/file-entry.mjs';
import { createLogger } from '#core/logger.mjs';
import { createPaths } from '#core/paths.mjs';
import { DELETE_CHUNK } from '#services/constants.mjs';
import { uploadName } from '#services/web-chat-uploads.mjs';
import { createManualClock } from '#test/clock.mjs';
import { signIn, startTestDaemon } from '#test/daemon.mjs';
import { createTestServices } from '#test/services.mjs';
import { createTestSchema, DRIVERS, PG_URL } from '#test/stores.mjs';
import { waitUntil } from '#test/wait.mjs';

import { UNKNOWN_UPLOADS_NAMESPACE } from '../constants.mjs';
import { createMessagingModule } from '../index.mjs';
import {
  dropDeletedUploads,
  dropUnknownUploads,
  pruneWebChat,
  webUploadDir,
} from '../web-chat.mjs';
import { slowPolling } from './fixtures/polling.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Paths } from '#core/types.d.ts' */
/** @import { StoreDriver, TestDaemonOptions, TestServices } from '#test/types.d.ts' */

/** Days the chat keeps files unless somebody changes it. */
const RETENTION = 90 * DAY_MS;

/**
 * The part of a node's context the cleanup needs.
 *
 * @param {TestServices} t - The services
 * @param {{ paths?: Paths, now?: number }} [node] - Another node that shares
 * the store, and the time
 * @returns {ModuleContext} The context
 */
const contextOf = (t, { paths = t.paths, now = Date.now() } = {}) =>
  /** @type {any} */ ({
    services: t.services,
    paths,
    nodeId: t.nodeId,
    clock: { now: () => now },
    log: createLogger({ level: 'silent' }),
    config: { cluster: { mode: 'member' } },
  });

/**
 * Writes a file into a node's upload folder.
 *
 * @param {Paths} paths - The node's paths
 * @param {string} name - Its name
 * @returns {Promise<string>} Where it is
 */
const writeUpload = async (paths, name) => {
  const path = join(webUploadDir(paths), name);

  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, 'private\n');

  return path;
};

/**
 * A file a person uploaded.
 *
 * @param {TestServices} t - The services
 * @param {string} personId - Whose
 * @param {string} name - Its name
 * @param {Paths} [paths] - The node that took it
 * @returns {Promise<string>} Where it is
 */
const upload = async (t, personId, name, paths = t.paths) => {
  const path = await writeUpload(paths, name);

  await t.services.webChat.addUpload({
    personId,
    kind: 'file',
    path,
    mime: 'text/plain',
    size: 8,
    original: name,
  });

  return path;
};

/**
 * The upload a file belongs to.
 *
 * @param {TestServices} t - The services
 * @param {string} path - The file
 * @returns {Promise<string>} The upload's id
 */
const uploadId = async (t, path) => {
  const row = await t.store.get(
    'SELECT id FROM web_chat_uploads WHERE path = ?',
    [path]
  );

  return String(row?.id);
};

/**
 * Starts a daemon on a database.
 *
 * @param {AsyncDisposableStack} stack - Stops it
 * @param {StoreDriver} driver - The database
 * @param {TestDaemonOptions} options - Its modules and intervals
 * @returns {ReturnType<typeof startTestDaemon>} The daemon
 */
const startOn = async (stack, driver, options) => {
  let env = {};

  if (driver === 'postgres') {
    const schema = await createTestSchema(String(PG_URL));
    stack.use(schema);
    env = { VESPIARY_STORE_URL: schema.url };
  }

  const d = await startTestDaemon({ ...options, env });
  stack.defer(() => d.stop());

  return d;
};

/**
 * What is in an upload folder, which the first upload makes.
 *
 * @param {string} dir - The folder
 * @returns {Promise<string[]>} The names
 */
const uploadsIn = async dir => {
  await mkdir(dir, { recursive: true });

  return readdir(dir);
};

/**
 * Uploads a file as the browser does.
 *
 * @param {Awaited<ReturnType<typeof startTestDaemon>>} d - The daemon
 * @param {Record<string, string>} headers - The session
 * @returns {ReturnType<typeof d.httpFetch>} The answer
 */
const putFile = (d, headers) =>
  d.httpFetch('/api/v1/messaging/web/uploads', {
    method: 'PUT',
    headers: {
      ...headers,
      'content-type': 'application/octet-stream',
      'x-file-name': 'note.txt',
    },
    body: 'private\n',
  });

it('deletes them on a satellite too, which had a chat of its own before', async () => {
  await using d = await startTestDaemon({
    modules: [],
    env: {
      VESPIARY_CLUSTER_MODE: 'satellite',
      VESPIARY_PRIMARY_URL: 'http://127.0.0.1:9',
      VESPIARY_NODE_TOKEN: 'vsp_made_up',
    },
    intervals: { deletedUploadsMs: 20 },
  });
  const { people } = d.services;
  await people.create({ name: 'Ada', roles: ['owner'] });
  const bo = await people.create({ name: 'Bo' });
  const path = await writeUpload(
    d.daemon.ctx.paths,
    uploadName(bo.id, 'bo.txt')
  );
  await people.remove(bo.id);
  await waitUntil(async () => {
    const kept = await pathExists(path);

    return !kept;
  });
});

for (const driver of DRIVERS) {
  describe(`files of the dashboard chat (${driver})`, () => {
    it("deletes a removed person's files on every node that has them, and no others", async () => {
      await using t = await createTestServices({ driver });
      const { people, webChat } = t.services;
      await people.create({ name: 'Ada', roles: ['owner'] });
      const bo = await people.create({ name: 'Bo' });
      const cy = await people.create({ name: 'Cy' });
      const formerLeader = createPaths(join(t.paths.home, 'other'));
      const sent = await upload(t, bo.id, 'sent.txt');
      const unsent = await upload(t, bo.id, 'unsent.txt');
      const elsewhere = await upload(t, bo.id, 'old.txt', formerLeader);
      const theirs = await upload(t, cy.id, 'theirs.txt');
      const alsoTheirs = await upload(t, cy.id, 'more.txt', formerLeader);
      const sentId = await uploadId(t, sent);
      await webChat.post({
        personId: bo.id,
        text: 'Look',
        uploadIds: [sentId],
      });

      // The daemon ends right after this: nothing but the record is left.
      await people.remove(bo.id);
      await dropDeletedUploads(contextOf(t));
      let left = await Promise.all([sent, unsent, theirs].map(pathExists));
      assert.deepEqual(left, [false, false, true]);

      await dropDeletedUploads(contextOf(t, { paths: formerLeader }));
      left = await Promise.all([elsewhere, alsoTheirs].map(pathExists));
      assert.deepEqual(left, [false, true]);
    });

    it('deletes what a stop left half-written, and the rest when one file stays', async () => {
      await using t = await createTestServices({ driver });
      await t.services.people.create({ name: 'Ada', roles: ['owner'] });
      const bo = await t.services.people.create({ name: 'Bo' });
      // A folder in the place of a file cannot be deleted like one.
      const stuck = await upload(t, bo.id, 'a.txt');
      await unlink(stuck);
      await mkdir(stuck);
      await upload(t, bo.id, 'b.txt');
      await writeUpload(t.paths, '.b.txt.0123456789ab.tmp');
      await t.services.people.remove(bo.id);

      const alerts = async () => {
        const events = await t.services.eventsLog.recent({ alerts: 'open' });

        return events.map(event => String(event.data.text));
      };
      // Once a minute, and the alert only once.
      await dropDeletedUploads(contextOf(t));
      await dropDeletedUploads(contextOf(t));
      const names = await readdir(webUploadDir(t.paths));
      assert.deepEqual(names, ['a.txt']);
      let open = await alerts();
      assert.equal(open.length, 1);
      assert.match(open[0], /cannot delete files from the dashboard chat/);

      await rmdir(stuck);
      await writeUpload(t.paths, 'a.txt');
      await dropDeletedUploads(contextOf(t));
      const kept = await pathExists(stuck);
      assert.equal(kept, false);
      open = await alerts();
      assert.deepEqual(open, []);
    });

    it("deletes all of a removed person's files, however many", async () => {
      await using t = await createTestServices({ driver });
      await t.services.people.create({ name: 'Ada', roles: ['owner'] });
      const bo = await t.services.people.create({ name: 'Bo' });
      for (let i = 0; i <= DELETE_CHUNK; i += 1) {
        await upload(t, bo.id, `${i}.txt`);
      }

      await t.services.people.remove(bo.id);
      await dropDeletedUploads(contextOf(t));
      const names = await readdir(webUploadDir(t.paths));
      assert.deepEqual(names, []);
    });

    it('keeps a file that has an upload again', async () => {
      await using t = await createTestServices({ driver });
      const ada = await t.services.people.create({ name: 'Ada' });
      const path = await upload(t, ada.id, 'back.txt');
      const id = await uploadId(t, path);
      await t.services.webChat.removeUpload(ada.id, id);
      await upload(t, ada.id, 'back.txt');

      await dropDeletedUploads(contextOf(t));
      const kept = await pathExists(path);
      assert.equal(kept, true);
    });

    it('deletes a file nobody sent, also when a stop came before its file', async () => {
      await using t = await createTestServices({ driver });
      const ada = await t.services.people.create({ name: 'Ada' });
      const messaging = await t.services.settings.get('messaging');
      const first = await upload(t, ada.id, 'first.txt');
      await pruneWebChat(
        contextOf(t, { now: t.clock.now() + 2 * HOUR_MS }),
        messaging
      );
      const kept = await pathExists(first);
      assert.equal(kept, false);

      const second = await upload(t, ada.id, 'second.txt');
      const third = await upload(t, ada.id, 'third.txt');
      t.clock.advance(2 * HOUR_MS);
      const fresh = await upload(t, ada.id, 'fresh.txt');
      const id = await uploadId(t, third);
      await t.services.webChat.removeUpload(ada.id, id);
      await t.services.webChat.prune({
        before: 0,
        pendingBefore: t.clock.now() - HOUR_MS,
      });
      await dropDeletedUploads(contextOf(t));
      const left = await Promise.all([second, third, fresh].map(pathExists));
      assert.deepEqual(left, [false, false, true]);
    });

    it('keeps files newer than a restored backup for as long as this chat keeps files', async () => {
      await using t = await createTestServices({ driver });
      const ada = await t.services.people.create({ name: 'Ada' });
      const known = await upload(t, ada.id, 'known.txt');
      const newer = await upload(t, ada.id, 'newer.txt');
      // The backup has no trace of it, unlike a deletion.
      await t.store.run('DELETE FROM web_chat_uploads WHERE path = ?', [newer]);
      // Its database keeps files for longer than the backup does.
      const sent = (Date.now() - 2 * RETENTION) / 1000;
      await utimes(newer, sent, sent);

      const clean = async (/** @type {number} */ now) => {
        await dropDeletedUploads(contextOf(t, { now }));
        await dropUnknownUploads(contextOf(t, { now }));

        return Promise.all([known, newer].map(pathExists));
      };
      const start = Date.now();
      let left = await clean(start);
      assert.deepEqual(left, [true, true]);
      left = await clean(start + RETENTION - HOUR_MS);
      assert.deepEqual(left, [true, true]);
      left = await clean(start + RETENTION);
      assert.deepEqual(left, [true, false]);
    });

    it('keeps unknown files while the retention cannot be read', async () => {
      await using t = await createTestServices({ driver });
      const { kv, settings } = t.services;
      const path = await writeUpload(t.paths, 'unknown.txt');
      await kv.set(UNKNOWN_UPLOADS_NAMESPACE, t.nodeId, { 'unknown.txt': 0 });
      await t.store.run(
        `INSERT INTO settings (key, value, version, updated_at)
         VALUES ('messaging', '{"channels":[{"platform":"newer"}]}', 7, 1)`
      );
      settings.invalidate();
      await dropUnknownUploads(contextOf(t));
      let kept = await pathExists(path);
      assert.equal(kept, true);

      await t.store.run("DELETE FROM settings WHERE key = 'messaging'");
      settings.invalidate();
      await dropUnknownUploads(contextOf(t));
      kept = await pathExists(path);
      assert.equal(kept, false);
    });

    it("deletes a removed person's files that are newer than a restored backup", async () => {
      await using t = await createTestServices({ driver });
      const ada = await t.services.people.create({
        name: 'Ada',
        roles: ['owner'],
      });
      const bo = await t.services.people.create({ name: 'Bo' });
      const hers = uploadName(ada.id, 'newer.txt');
      await writeUpload(t.paths, hers);
      await writeUpload(t.paths, uploadName(bo.id, 'newer.txt'));
      await writeUpload(t.paths, 'whose.txt');
      await t.services.people.remove(bo.id);

      await dropDeletedUploads(contextOf(t));
      const left = await readdir(webUploadDir(t.paths));
      assert.deepEqual(left.toSorted(), [hers, 'whose.txt'].toSorted());
    });

    it('deletes the files on a node that does not lead, without being asked', async () => {
      await using stack = new AsyncDisposableStack();
      const d = await startOn(stack, driver, {
        modules: [],
        intervals: { deletedUploadsMs: 20 },
      });
      const { people, webChat } = d.services;
      await people.create({ name: 'Ada', roles: ['owner'] });
      const bo = await people.create({ name: 'Bo' });
      const path = await writeUpload(d.daemon.ctx.paths, 'bo.txt');
      await webChat.addUpload({
        personId: bo.id,
        kind: 'file',
        path,
        mime: 'text/plain',
        size: 8,
        original: 'bo.txt',
      });
      const response = await d.adminFetch(`/api/v1/people/${bo.id}`, {
        method: 'DELETE',
      });
      assert.equal(response.status, 204);
      await waitUntil(async () => {
        const kept = await pathExists(path);

        return !kept;
      });
    });

    it('looks for unknown files without being asked', async test => {
      await using stack = new AsyncDisposableStack();
      const d = await startOn(stack, driver, {
        modules: [],
        intervals: { housekeepingMs: 20 },
      });
      const { ctx } = d.daemon;
      const clock = createManualClock(ctx.clock.now());
      test.mock.method(ctx.clock, 'now', clock.now);
      const path = await writeUpload(ctx.paths, 'unknown.txt');
      await waitUntil(
        async () => {
          const seen = await d.services.kv.get(
            UNKNOWN_UPLOADS_NAMESPACE,
            ctx.nodeId
          );
          return seen?.['unknown.txt'] === clock.now();
        },
        { what: 'the periodic scan to record the unknown upload' }
      );
      const kept = await pathExists(path);
      assert.equal(kept, true);

      clock.advance(RETENTION);
      await waitUntil(
        async () => {
          const exists = await pathExists(path);

          return !exists;
        },
        { what: 'the periodic scan to remove the expired upload' }
      );
    });

    it('leaves no file of a person removed during the upload, nor a row of one not written', async () => {
      await using stack = new AsyncDisposableStack();
      const d = await startOn(stack, driver, {
        modules: [createMessagingModule({ intervals: slowPolling })],
      });
      const { ctx } = d.daemon;
      const { people, webChat } = d.services;
      const ada = await people.create({ name: 'Ada', roles: ['owner'] });
      const dir = webUploadDir(ctx.paths);
      const add = webChat.addUpload;

      for (const removedFirst of [true, false]) {
        const bo = await people.create({ name: 'Bo', roles: ['owner'] });
        const { headers } = await signIn(d, bo.id);
        const during = mock.method(
          webChat,
          'addUpload',
          async (/** @type {Parameters<typeof add>[0]} */ input) => {
            if (removedFirst) {
              await people.remove(bo.id);
            }
            const row = await add(input);
            await people.remove(bo.id);

            return row;
          }
        );
        await putFile(d, headers);
        during.mock.restore();
        await assert.rejects(people.get(bo.id), { code: 'E_NOT_FOUND' });
        await dropDeletedUploads(ctx);
        const left = await uploadsIn(dir);
        assert.deepEqual(left, [], `removed first: ${removedFirst}`);
      }

      // Nothing can be written where the folder is a file.
      await rm(dir, { recursive: true, force: true });
      await writeFile(dir, '');
      const hers = await signIn(d, ada.id);
      const failed = await putFile(d, hers.headers);
      assert.equal(failed.status, 500);
      const waiting = await webChat.pendingUploads(ada.id);
      assert.equal(waiting, 0);
    });
  });
}
