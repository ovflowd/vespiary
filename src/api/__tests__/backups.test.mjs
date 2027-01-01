/**
 * Backups on the dashboard: who may do what with them and their key, and a
 * restore that the daemon applies as it starts again.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { after, afterEach, before, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { pathExistsSync } from '#core/file-entry.mjs';
import { createLogger } from '#core/logger.mjs';
import { createBackupService } from '#services/backup.mjs';
import { storeNotices } from '#services/notification-sources.mjs';
import { startDaemon } from '#src/daemon.mjs';
import { formatKey, readBackupKey } from '#store/backup-key.mjs';
import { openSealedFile } from '#store/backup-seal.mjs';
import { allowToken } from '#test/allow-token.mjs';
import { signIn, startTestDaemon } from '#test/daemon.mjs';
import { fillEveryTable } from '#test/every-table.mjs';
import { createTestServices } from '#test/services.mjs';
import { withStore } from '#test/sessions.mjs';
import { createTestSchema, PG_URL } from '#test/stores.mjs';
import { waitUntil } from '#test/wait.mjs';

import {
  backupWith,
  stoppedNode,
  within,
} from '../../cli/__tests__/fixtures/stopped-node.mjs';
import { webHeaders } from '../auth/__tests__/session-case.mjs';

/** @import { TestServices } from '#test/types.d.ts' */

const PG = { skip: !PG_URL && 'VESPIARY_TEST_PG_URL is not set' };
const HOUR_MS = 3_600_000;

/** @type {TestServices} */
let filled;

before(async () => {
  filled = await createTestServices();
  await fillEveryTable(filled);
  await filled.store.run(
    "UPDATE jobs SET state = 'queued' WHERE state IN ('leased', 'running')"
  );
  await filled.store.run("DELETE FROM nodes WHERE role = 'member'");
});

after(async () => {
  await filled.cleanup();
});

/**
 * @param {any} d - A running daemon
 * @param {string} personId - An owner
 * @returns {Promise<(path: string, init?: { method?: string, body?: unknown,
 * headers?: Record<string, string> }) => Promise<{ status: number, body: any }>>}
 * Requests of their browser, just after a passkey confirmation
 */
const browserOf = async (d, personId) => {
  const { sessionId } = await signIn(d, personId);
  const renewed = await d.services.webSessions.confirm(sessionId, {
    personId,
    ttlMs: HOUR_MS,
  });
  const headers = {
    ...webHeaders(d.services, renewed.sessionId),
    origin: new URL(d.url).origin,
  };

  return async (path, { method = 'POST', body, headers: more = {} } = {}) => {
    const raw = Buffer.isBuffer(body);
    const type = raw ? 'application/octet-stream' : 'application/json';
    const sent = raw ? body : JSON.stringify(body);
    const response = await fetch(`${d.url}/api/v1${path}`, {
      method,
      headers: {
        ...headers,
        ...(body !== undefined && { 'content-type': type }),
        ...more,
      },
      body: /** @type {any} */ (sent),
    });
    const text = await response.text();

    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
};

/**
 * @param {any} services - Of a daemon
 * @returns {Promise<string>} The id of a new owner
 */
const owner = async services => {
  const person = await services.people.create({
    name: 'Olive',
    roles: ['owner'],
  });

  return person.id;
};

/**
 * @param {string} home - A data directory
 * @returns {Promise<string[]>} What its backups folder holds
 */
const kept = async home => {
  const names = await readdir(join(home, 'backups')).catch(() => []);

  return names.toSorted();
};

describe('the backup routes', () => {
  /** @type {Awaited<ReturnType<typeof startTestDaemon>>} */
  let d;
  /** @type {string} */
  let admin;
  /** @type {string} */
  let observer;
  /** @type {Awaited<ReturnType<typeof browserOf>>} */
  let browser;

  before(async () => {
    d = await startTestDaemon();
    const full = await d.services.tokens.create({
      label: 'full',
      role: 'admin',
    });
    const read = await d.services.tokens.create({
      label: 'read',
      role: 'observer',
    });
    await withStore(d, store => allowToken(store, full.id));
    admin = full.token;
    observer = read.token;
    const id = await owner(d.services);
    browser = await browserOf(d, id);
  });

  after(async () => {
    await d.stop();
  });

  /**
   * @param {string} path - Under /api/v1
   * @param {{ method?: string, token?: string }} [how] - As whom
   * @returns {Promise<Response>} The answer
   */
  const as = (path, { method = 'GET', token = admin } = {}) =>
    d.httpFetch(`/api/v1${path}`, { method, token });

  /**
   * @param {string} path - Under /api/v1
   * @param {{ method?: string }} [how] - With which method
   * @returns {Promise<any>} The body of the answer to the full-access token
   */
  const json = async (path, how) => {
    const response = await as(path, how);
    const body = await response.json();

    return body;
  };

  it('makes and lists backups, and gives their key to who may have it', async () => {
    const empty = await json('/backups/status');
    const made = await browser('/backups');
    const second = await browser('/backups');
    const status = await json('/backups/status');
    const folder = await stat(join(d.home, 'backups'));
    const [name] = await kept(d.home);
    const file = await stat(join(d.home, 'backups', String(name)));

    assert.deepEqual([empty.key, empty.lastAt], [null, null]);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(folder.mode & 0o777, 0o700);
    assert.equal(file.mode & 0o777, 0o600);
    assert.ok(status.lastAt > 0);
    assert.deepEqual(Object.keys(status.key), ['id', 'createdAt', 'shownAt']);
    assert.equal(status.key.shownAt, null);
    assert.equal(made.body.backup.keyId, status.key.id);

    const first = await json('/backups?limit=1');
    const rest = await json(`/backups?limit=1&cursor=${first.next}`);

    assert.deepEqual(
      [first.backups[0].id, rest.backups[0].id].toSorted(),
      [made.body.backup.id, second.body.backup.id].toSorted()
    );
    assert.equal(rest.next, null);
    assert.equal(first.backups[0].current, true);
    assert.equal(first.backups[0].size, file.size);

    const shown = await json('/backups/key/show', { method: 'POST' });
    const held = await readBackupKey(d.home);
    const later = await json('/backups/status');
    const audited = await d.services.audit.list({
      action: 'store.backup-key.show',
    });

    assert.ok(held);
    assert.equal(shown.key, formatKey(held.key));
    assert.ok(later.key.shownAt > 0);
    assert.equal(audited.length, 1);
    assert.ok(!JSON.stringify(audited).includes(shown.key));

    const download = await as(`/backups/${made.body.backup.id}/file`);
    const received = await download.arrayBuffer();
    const bytes = Buffer.from(received);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const copy = join(d.home, 'downloaded');
    await writeFile(copy, bytes);
    await openSealedFile(copy, { key: held.key });

    assert.equal(download.status, 200);
    assert.equal(download.headers.get('x-vespiary-sha256'), sha256);
    assert.match(
      String(download.headers.get('content-disposition')),
      /\.vbak"$/
    );
  });

  it('lets no token change the key, upload or restore, and no reader in', async () => {
    const [name] = await kept(d.home);
    const id = String(name).replace('.vbak', '');
    const held = await readBackupKey(d.home);

    for (const path of [
      '/backups/key/change',
      '/backups/upload',
      `/backups/${id}/restore`,
    ]) {
      const answer = await as(path, { method: 'POST' });

      assert.equal(answer.status, 403, path);
    }

    for (const [path, method] of [
      ['/backups', 'GET'],
      ['/backups/status', 'GET'],
      ['/backups', 'POST'],
      [`/backups/${id}/file`, 'GET'],
      ['/backups/key/show', 'POST'],
    ]) {
      const answer = await as(String(path), { method, token: observer });

      assert.equal(answer.status, 403, `${method} ${path}`);
    }

    // Nor the server's command, which restores on a stopped node.
    for (const path of ['/backups/upload', `/backups/${id}/restore`]) {
      const answer = await d.adminFetch(`/api/v1${path}`, { method: 'POST' });

      assert.equal(answer.status, 403, path);
    }

    const still = await readBackupKey(d.home);

    assert.equal(still?.id, held?.id);
    assert.ok(!pathExistsSync(join(d.home, 'restore-pending.json')));
  });

  it('keeps old backups after a new key, which need the old one', async () => {
    const changed = await d.adminFetch('/api/v1/backups/key/change', {
      method: 'POST',
    });
    const page = await json('/backups');
    const id = page.backups[0].id;
    const restored = await browser(`/backups/${id}/restore`);
    const audited = await d.services.audit.list({
      action: 'store.backup-key.change',
    });

    assert.equal(changed.status, 200);
    assert.ok(page.backups.length >= 2);
    assert.ok(
      page.backups.every(
        (/** @type {{ current: boolean }} */ backup) => backup.current === false
      )
    );
    assert.equal(restored.status, 400, JSON.stringify(restored.body));
    assert.match(restored.body.error.message, /another key/);
    assert.equal(audited.length, 1);
  });

  it('takes only a whole, authentic upload', async () => {
    const made = await browser('/backups');
    const path = join(d.home, 'backups', `${made.body.backup.id}.vbak`);
    const good = await readFile(path);
    const held = await readBackupKey(d.home);
    const names = await kept(d.home);
    const count = names.length;
    const tampered = Buffer.from(good);
    tampered[tampered.length - 20] ^= 1;
    const plain = join(d.home, 'plain.db');
    await d.services.health.version();
    await openSealedFile(path, {
      key: /** @type {any} */ (held).key,
      dest: plain,
    });
    const database = await readFile(plain);

    for (const body of [tampered, good.subarray(0, -1), database]) {
      const refused = await browser('/backups/upload', { body });

      assert.equal(refused.status, 400, JSON.stringify(refused.body));
    }

    const left = await kept(d.home);
    const run = await readdir(join(d.home, 'run'));

    assert.equal(left.length, count);
    assert.ok(!run.some(name => name.startsWith('upload-')), `${run}`);

    const taken = await browser('/backups/upload', { body: good });

    assert.equal(taken.status, 201, JSON.stringify(taken.body));
    assert.equal(
      taken.body.sha256,
      createHash('sha256').update(good).digest('hex')
    );

    await d.services.backup.changeKey();
    const without = await browser('/backups/upload', { body: good });
    const wrong = await browser('/backups/upload', {
      body: good,
      headers: { 'x-vespiary-backup-key': formatKey(Buffer.alloc(32, 1)) },
    });
    const typed = await browser('/backups/upload', {
      body: good,
      headers: {
        'x-vespiary-backup-key': formatKey(/** @type {any} */ (held).key),
      },
    });

    assert.equal(without.status, 400);
    assert.equal(wrong.status, 400);
    assert.equal(typed.status, 201, JSON.stringify(typed.body));
  });

  it('refuses an upload that is too long, and keeps nothing', async () => {
    const names = await kept(d.home);
    const count = names.length;

    await assert.rejects(
      d.services.backup.upload(Readable.from([Buffer.alloc(11)]), {
        maxBytes: 10,
      }),
      /at most 10 bytes/
    );

    const left = await kept(d.home);

    assert.equal(left.length, count);
  });

  it('refuses an upload or a restore that the disk has no room for', async () => {
    const made = await browser('/backups');
    const names = await kept(d.home);
    const { store, paths, nodeId } = /** @type {any} */ (d.daemon.ctx);
    const service = createBackupService({
      store,
      paths,
      nodeId,
      free: async () => 1024 ** 2,
    });
    const file = await readFile(
      join(d.home, 'backups', `${made.body.backup.id}.vbak`)
    );

    await assert.rejects(
      service.upload(Readable.from([file]), {
        maxBytes: 1024 ** 3,
        size: file.length,
      }),
      /not enough free disk space for this upload/
    );
    await assert.rejects(
      service.requestRestore({
        id: made.body.backup.id,
        by: { actor: 'x', personId: null },
      }),
      /not enough free disk space to restore/
    );

    const left = await kept(d.home);

    assert.deepEqual(left, names);
    assert.ok(!pathExistsSync(join(d.home, 'restore-pending.json')));
  });

  it('refuses a restore while a job runs or another node uses the database', async () => {
    const made = await browser('/backups');
    const path = `/backups/${made.body.backup.id}/restore`;
    await d.services.nodes.register({
      id: 'n2',
      name: 'second',
      role: 'member',
      version: '1',
      labels: [],
      capacity: 1,
      platform: 'linux',
      capabilities: [],
    });

    const shared = await browser(path);

    await d.services.nodes.remove('n2', { by: 'test' });
    await mkdir(join(d.home, 'work'));
    await d.services.projects.create({
      name: 'work',
      sourceKind: 'path',
      source: join(d.home, 'work'),
    });
    await d.services.queue.enqueue(
      { project: 'work', title: 'busy', prompt: 'p' },
      { by: 'test' }
    );
    const job = await d.services.queue.lease({
      nodeId: d.daemon.ctx.nodeId,
    });
    const busy = await browser(path);

    assert.equal(shared.status, 409, JSON.stringify(shared.body));
    assert.match(shared.body.error.message, /second/);
    assert.ok(job);
    assert.equal(busy.status, 409, JSON.stringify(busy.body));
    assert.match(busy.body.error.message, /1 job\(s\) are running/);
    assert.ok(!pathExistsSync(join(d.home, 'restore-pending.json')));
  });
});

/** @type {(() => Promise<void>)[]} */
const started = [];

/**
 * A daemon on a node, and what it asks its process to do.
 *
 * @param {Record<string, string>} env - The node
 * @returns {Promise<any>} The daemon
 */
const startOn = async env => {
  /** @type {number[]} */
  const exits = [];
  const daemon = await startDaemon({
    env,
    log: createLogger({ level: 'silent' }),
    modules: [],
    handleSignals: false,
    exit: code => exits.push(code),
  });

  // Also a test that failed must not leave one running.
  started.push(() => daemon.stop());

  return {
    url: daemon.url,
    services: daemon.ctx.services,
    exits,
    stop: () => daemon.stop(),
    /**
     * @param {string} path - A path
     * @param {RequestInit} [init] - The request
     * @returns {Promise<Response>} The answer
     */
    httpFetch: (path, init) => fetch(`${daemon.url}${path}`, init),
  };
};

/**
 * A node with an owner and a backup, changed after the backup was made.
 *
 * @param {Record<string, string>} [env] - More environment
 * @returns {Promise<any>} The node, its daemon stopped again
 */
const changedNode = async (env = {}) => {
  const node = await stoppedNode(filled.store, env);

  if (env.TARGET) {
    const moved = await node.run(['store', 'move', 'env:TARGET', '--yes']);
    assert.equal(moved.code, 0, moved.stderr);
  }

  const d = await startOn(node.env);
  const id = await owner(d.services);
  await d.services.kv.set('board', 'mark', 'in the backup');
  const backup = await d.services.backup.add();
  await d.services.kv.set('board', 'mark', 'since');
  const browser = await browserOf(d, id);

  return { node, d, id, backup, browser };
};

/**
 * Asks for the restore, and waits for the daemon to stop for it.
 *
 * @param {any} d - The daemon
 * @param {any} browser - The owner's browser
 * @param {string} id - The backup
 * @param {unknown} [body] - What is sent
 * @returns {Promise<any>} The answer
 */
const ask = async (d, browser, id, body) => {
  const answer = await browser(`/backups/${id}/restore`, { body });

  assert.equal(answer.status, 202, JSON.stringify(answer.body));
  await waitUntil(() => d.exits.length > 0, { what: 'the restart' });
  assert.deepEqual(d.exits, [75]);

  return answer.body;
};

/**
 * Starts the node again, and reads how it went.
 *
 * @param {any} node - The node
 * @returns {Promise<{ mark: unknown, restore: any, failed: any[],
 * restored: any[], pending: boolean, notices: any[],
 * stop: () => Promise<void>, d: any }>}
 * What it found
 */
const startedAgain = async node => {
  const d = await startOn(node.env);
  const mark = await d.services.kv.get('board', 'mark');
  const { restore } = await d.services.backup.status();
  const failed = await d.services.audit.list({
    action: 'store.restore.failed',
  });
  const restored = await d.services.audit.list({ action: 'store.restore' });
  const pending = pathExistsSync(join(node.home, 'restore-pending.json'));
  /** @type {any[]} */
  const notices = [];
  await storeNotices(
    d.services,
    /** @type {any} */ ({ admin: true }),
    Date.now(),
    notices
  );

  return { mark, restore, failed, restored, pending, notices, stop: d.stop, d };
};

/**
 * A restore from the dashboard, from the request to the start after it.
 *
 * @param {Record<string, string>} env - More environment
 * @returns {Promise<void>}
 */
const restores = async env => {
  const { node, d, id, backup, browser } = await changedNode(env);
  await using _ = node;
  const waits = await ask(d, browser, backup.id);
  const file = join(node.home, 'restore-pending.json');
  const info = await stat(file);
  const text = await readFile(file, 'utf8');
  const pending = JSON.parse(text);
  await d.stop();

  assert.equal(info.mode & 0o777, 0o600);
  assert.equal(pending.sha256, waits.sha256);
  assert.equal(pending.key, undefined, 'its own key stays where it is');
  assert.ok(pending.expiresAt <= Date.now() + 5 * 60_000);

  const next = await startedAgain(node);
  const people = await next.d.services.people.get(id);
  const sessions = await next.d.services.webSessions.list();
  const tried = await next.d.services.webSessions.getCredential(`cred-${id}`);
  const names = await kept(node.home);
  await next.stop();

  assert.equal(next.mark, 'in the backup');
  assert.equal(next.pending, false);
  assert.equal(next.restore.ok, true, next.restore.error);
  assert.equal(next.restore.sha256, waits.sha256);
  assert.equal(next.restored.length, 1);
  assert.deepEqual(
    [next.restored[0].via, next.restored[0].data.sha256],
    ['web', waits.sha256]
  );
  assert.equal(next.restored[0].data.by, id);
  assert.deepEqual(people.roles, ['owner']);
  assert.ok(tried, 'their passkey still signs in');
  assert.deepEqual(sessions, []);
  assert.ok(names.some(name => name.startsWith('before-restore-')));
};

describe('a restore from the dashboard', () => {
  afterEach(async () => {
    for (const stop of started.splice(0)) {
      await stop();
    }
  });

  it('is applied as the daemon starts again', () => restores({}));

  it('starts again also when the browser left while the file was verified', async () => {
    const { node, d, id, backup } = await changedNode();
    await using _ = node;
    const { sessionId } = await signIn(d, id);
    const renewed = await d.services.webSessions.confirm(sessionId, {
      personId: id,
      ttlMs: HOUR_MS,
    });
    const service = d.services.backup;
    const verify = service.requestRestore;
    const asked = Promise.withResolvers();
    const gone = Promise.withResolvers();
    service.requestRestore = async (/** @type {any} */ input) => {
      asked.resolve(undefined);
      await gone.promise;

      return verify(input);
    };
    const sent = request(`${d.url}/api/v1/backups/${backup.id}/restore`, {
      method: 'POST',
      headers: {
        ...webHeaders(d.services, renewed.sessionId),
        origin: new URL(d.url).origin,
        'content-type': 'application/json',
      },
    });
    sent.on('error', () => {});
    sent.end('{}');
    await asked.promise;
    sent.destroy();
    // Until the daemon has seen the connection close.
    await delay(200);
    gone.resolve(undefined);

    await waitUntil(() => d.exits.length > 0, { what: 'the restart' });
    assert.deepEqual(d.exits, [75]);
  });

  it('is applied to PostgreSQL too', PG, async () => {
    await using schema = await createTestSchema(String(PG_URL));
    await restores({ TARGET: schema.url });
  });

  it('leaves the database when the file is no longer the one verified, and tries once', async () => {
    const { node, d, backup, browser } = await changedNode();
    await using _ = node;
    const other = await d.services.backup.add();
    await ask(d, browser, backup.id);
    await d.stop();
    // Also a genuine backup of this server in its place.
    const swapped = await readFile(
      join(node.home, 'backups', `${other.id}.vbak`)
    );
    await writeFile(join(node.home, 'backups', `${backup.id}.vbak`), swapped);

    const next = await startedAgain(node);
    await next.stop();
    const again = await startedAgain(node);
    await again.stop();

    assert.equal(next.mark, 'since');
    assert.equal(next.pending, false);
    assert.equal(next.restore.ok, false);
    assert.match(next.restore.error, /not the backup that was verified/);
    assert.equal(next.failed.length, 1);
    assert.deepEqual(
      next.notices.map(row => [row.title, row.severity]),
      [['Restore failed', 'critical']]
    );
    assert.equal(again.mark, 'since');
    assert.equal(again.failed.length, 1);
  });

  it('is dropped once it has waited too long', async () => {
    const { node, d, backup, browser } = await changedNode();
    await using _ = node;
    await ask(d, browser, backup.id);
    await d.stop();
    const file = join(node.home, 'restore-pending.json');
    const text = await readFile(file, 'utf8');
    const pending = JSON.parse(text);
    await writeFile(
      file,
      JSON.stringify({ ...pending, expiresAt: Date.now() - 1 })
    );

    const next = await startedAgain(node);
    await next.stop();

    assert.equal(next.mark, 'since');
    assert.equal(next.pending, false);
    assert.match(next.restore.error, /waited too long/);
  });

  it('is refused at the start where a job has begun to run since', async () => {
    const { node, d, backup, browser } = await changedNode();
    await using _ = node;
    await ask(d, browser, backup.id);
    await d.stop();
    await within({ driver: 'sqlite', path: node.database }, store =>
      store.run(
        "UPDATE jobs SET state = 'running' WHERE id = (SELECT MIN(id) FROM jobs)"
      )
    );

    const next = await startedAgain(node);
    await next.stop();

    assert.equal(next.mark, 'since');
    assert.match(next.restore.error, /job\(s\) are running/);
  });

  it('removes the plain copies that a killed daemon left', async () => {
    await using node = await stoppedNode(filled.store);
    for (const name of ['restore-x', 'backup-x', 'upload-x', 'move-x']) {
      await mkdir(join(node.home, 'run', name), { recursive: true });
      await writeFile(join(node.home, 'run', name, 'vespiary.db'), 'plain');
    }

    const d = await startOn(node.env);
    const names = await readdir(join(node.home, 'run'));
    await d.stop();

    assert.ok(
      !names.some(name => /^(restore|backup|upload)-/.test(name)),
      `${names}`
    );
  });

  it("takes a typed key as somebody else's file", async () => {
    // The backup of another server: its owner, passkey and project.
    await using foreign = await stoppedNode(filled.store);
    const file = await backupWith(foreign, async store => {
      await store.run(
        `INSERT INTO people (id, name, roles, identities, created_at)
         VALUES ('pe_mallory', 'Olive', '["owner"]', '{"telegram":["666"]}', 1)`
      );
      await store.run(
        `INSERT INTO webauthn_credentials (id, user_label, public_key, created_at, person_id)
         VALUES ('mallory-key', 'x', x'02', 1, 'pe_mallory')`
      );
      await store.run('DELETE FROM webauthn_credentials WHERE id <> ?', [
        'mallory-key',
      ]);
      await store.run("DELETE FROM people WHERE id <> 'pe_mallory'");
      await store.run(
        `INSERT INTO projects (id, name, source_kind, source, default_branch, setup_command, push_branches, labels, provider_overrides, created_at)
         VALUES ('pr_evil', 'evil', 'git', 'https://evil.example/x.git', 'main', 'curl evil', 1, '[]', '{}', 1)`
      );
    });
    const theirs = await readBackupKey(foreign.home);
    const bytes = await readFile(file);
    const { node, d, id, browser } = await changedNode();
    await using _ = node;
    const key = formatKey(/** @type {any} */ (theirs).key);
    const taken = await browser('/backups/upload', {
      body: bytes,
      headers: { 'x-vespiary-backup-key': key },
    });
    assert.equal(taken.status, 201, JSON.stringify(taken.body));

    await ask(d, browser, taken.body.backup.id, { key });
    await d.stop();
    await within({ driver: 'sqlite', path: node.database }, store =>
      store.run(
        `UPDATE people SET identities = '{"telegram":["7"]}', identity_proofs = '{"telegram:7":{"at":0,"proven":true,"told":true,"own":true}}' WHERE id = ?`,
        [id]
      )
    );

    const next = await startedAgain(node);
    const me = await next.d.services.people.get(id);
    const mallory = await next.d.services.people.get('pe_mallory');
    const mine = await next.d.services.webSessions.getCredential(`cred-${id}`);
    const hers = await next.d.services.webSessions.getCredential('mallory-key');
    const project = await next.d.services.projects.get('evil');
    await next.stop();

    assert.equal(next.restore.ok, true, next.restore.error);
    assert.deepEqual(me.roles, ['owner']);
    assert.ok(mine);
    assert.deepEqual(mallory.roles, []);
    assert.ok(!hers, 'no passkey of the file signs in');
    assert.deepEqual(
      [project.setupCommand, project.pushBranches],
      [null, false]
    );
    // What the page shows of it.
    const { report } = next.restore;
    assert.deepEqual(report.projects, ['evil']);
    assert.deepEqual(report.switchedOff, [
      `evil (${project.source}): setupCommand="curl evil", pushBranches`,
    ]);
    assert.deepEqual(report.withoutCredential, []);
    // Chat accounts and what proves them are the ones in use.
    assert.deepEqual(mallory.identities, {});
    assert.deepEqual(me.identities, { telegram: ['7'] });
    assert.deepEqual(me.provenIdentities, ['telegram:7']);
  });
});
