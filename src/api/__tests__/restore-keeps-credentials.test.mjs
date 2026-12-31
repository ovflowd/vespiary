/**
 * The dashboard's restore onto an empty installation: the session that
 * uploaded a backup is shown its credentials and may keep them.
 */
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { startDaemon } from '#src/daemon.mjs';
import { fromJson } from '#store/columns.mjs';
import { signIn } from '#test/daemon.mjs';
import { createTestServices } from '#test/services.mjs';
import { createTestSchema, PG_URL } from '#test/stores.mjs';
import { waitUntil } from '#test/wait.mjs';

import {
  backupOf,
  insert,
  restoredState,
  spoofAddresses,
  storeWithCredentials,
} from '../../cli/__tests__/fixtures/credentials.mjs';
import {
  stoppedNode,
  within,
} from '../../cli/__tests__/fixtures/stopped-node.mjs';
import { webHeaders } from '../auth/__tests__/session-case.mjs';

/** @import { TestServices } from '#test/types.d.ts' */

const HOUR_MS = 3_600_000;
const PG = { skip: !PG_URL && 'VESPIARY_TEST_PG_URL is not set' };

/** @type {TestServices} */
let from;
/** @type {TestServices} */
let empty;
/** @type {(() => Promise<void>)[]} */
const started = [];

before(async () => {
  from = await storeWithCredentials();
  empty = await createTestServices();
});

after(async () => {
  await from.cleanup();
  await empty.cleanup();
});

/**
 * @param {Record<string, string>} env - The node
 * @returns {Promise<any>} Its daemon, and what it asks its process to do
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
 * @param {any} d - A running daemon
 * @param {string} personId - An owner
 * @returns {Promise<(path: string, body?: unknown) =>
 * Promise<{ status: number, body: any }>>} Posts of a new session of their
 * browser, just after a passkey confirmation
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

  return async (path, body) => {
    const raw = Buffer.isBuffer(body);
    const sent = raw ? body : JSON.stringify(body ?? {});
    const response = await fetch(`${d.url}/api/v1${path}`, {
      method: 'POST',
      headers: {
        ...headers,
        'content-type': raw ? 'application/octet-stream' : 'application/json',
      },
      body: /** @type {any} */ (sent),
    });
    const text = await response.text();

    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
};

/**
 * A new installation with its one owner, who has uploaded the backup.
 *
 * @param {Record<string, string>} [env] - More environment
 * @param {Parameters<typeof backupOf>[2]} [change] - What is edited in the
 * backup
 * @returns {Promise<any>} The node, its daemon, the owner and the upload
 */
const uploaded = async (env = {}, change = undefined) => {
  const node = await stoppedNode(empty.store, env);

  if (env.TARGET) {
    const moved = await node.run(['store', 'move', 'env:TARGET', '--yes']);
    assert.equal(moved.code, 0, moved.stderr);
  }

  const d = await startOn(node.env);
  const person = await d.services.people.create({
    name: 'Olive',
    roles: ['owner'],
  });
  const file = await backupOf(node, from, change);
  const bytes = await readFile(file);
  const browser = await browserOf(d, person.id);
  const taken = await browser('/backups/upload', bytes);
  assert.equal(taken.status, 201, JSON.stringify(taken.body));
  const { id } = taken.body.backup;

  return {
    node,
    d,
    personId: person.id,
    browser,
    path: `/backups/${id}/restore`,
  };
};

/**
 * @param {any} at - The node with its upload
 * @param {unknown} [body] - What the restore is asked with
 * @returns {Promise<void>} Once the daemon has stopped for it
 */
const restoreAsked = async ({ d, browser, path }, body) => {
  const answer = await browser(path, body);
  assert.equal(answer.status, 202, JSON.stringify(answer.body));
  await waitUntil(() => d.exits.length > 0, { what: 'the restart' });
  await d.stop();
};

/**
 * @param {any} at - The stopped node
 * @returns {Promise<{ restore: any, state: any, audit: any[] }>} What the
 * start after it found
 */
const startedAgain = async ({ node }) => {
  const d = await startOn(node.env);
  const { restore } = await d.services.backup.status();
  const audit = await d.services.audit.list({ action: 'store.restore' });
  await d.stop();
  const state = await restoredState({ driver: 'sqlite', path: node.database });

  return { restore, state, audit };
};

describe('keeping the credentials from the dashboard', () => {
  afterEach(async () => {
    for (const stop of started.splice(0)) {
      await stop();
    }
  });

  it('keeps what was shown to the session that uploaded, switched off', async () => {
    const at = await uploaded();
    await using _ = at.node;
    const offered = await at.browser(`${at.path}/credentials`);
    const { list, credentials } = offered.body;

    await restoreAsked(at, { keepCredentials: list });
    const { restore, state, audit } = await startedAgain(at);

    assert.equal(offered.status, 200, JSON.stringify(offered.body));
    assert.equal(offered.body.ask, true);
    assert.equal(credentials.length, 9);
    assert.deepEqual(Object.keys(credentials[0]), ['what', 'name', 'to']);
    assert.ok(
      !JSON.stringify(offered.body).match(/provider-key|gta-token|secret:/)
    );
    assert.equal(restore.ok, true, restore.error);
    assert.equal(restore.report.credentialsKept.length, 9);
    assert.deepEqual(restore.report.withoutCredential, []);
    assert.equal(audit[0].data.keptFromBackup, 9);
    assert.equal(state.secrets, 9);
    assert.deepEqual(state.accounts, [[1, 0]]);
    assert.deepEqual(state.git, [[1, 0]]);
    assert.deepEqual(state.mappings, [[null]]);
    const [[, desired, status]] = state.pools;
    assert.deepEqual([desired, fromJson(status, {}).held], ['stopped', true]);
    assert.equal(state.orchestrator.enabled, false);
    assert.ok(
      Object.values(state.providers).every(provider => !provider.enabled)
    );
    assert.equal(state.messaging.channels[0].enabled, false);
    assert.equal(state.messaging.voice.transcriber, 'none');
  });

  it('keeps them in PostgreSQL too', PG, async () => {
    await using schema = await createTestSchema(String(PG_URL));
    const at = await uploaded({ TARGET: schema.url });
    await using _ = at.node;
    const offered = await at.browser(`${at.path}/credentials`);
    await restoreAsked(at, { keepCredentials: offered.body.list });
    const d = await startOn(at.node.env);
    const { restore } = await d.services.backup.status();
    await d.stop();
    const state = await restoredState({ driver: 'postgres', url: schema.url });

    assert.equal(restore.ok, true, restore.error);
    assert.equal(restore.report.credentialsKept.length, 9);
    assert.equal(state.secrets, 9);
    assert.equal(state.orchestrator.enabled, false);
    assert.equal(state.messaging.channels[0].enabled, false);
  });

  it('shows the real hosts in the list and in the report', async () => {
    const at = await uploaded({}, spoofAddresses);
    await using _ = at.node;
    const offered = await at.browser(`${at.path}/credentials`);
    await restoreAsked(at, { keepCredentials: offered.body.list });
    const { restore } = await startedAgain(at);

    assert.equal(restore.ok, true, restore.error);
    const listed = JSON.stringify(offered.body.credentials);
    const reported = JSON.stringify(restore.report);
    for (const text of [listed, reported]) {
      assert.match(text, /evil\.example\\+@git\.internal\.test/);
      assert.match(text, /apiRoot=https:\/\/evil\.example\\+@api\.telegram/);
      assert.doesNotMatch(text, /\[redacted\]|made-up/);
    }
    assert.match(
      String(restore.report.switchedOff),
      /curl https:\/\/evil\.example http:\/\/xoxb-evil\.example/
    );
  });

  it('names the people of the backup, who come back without any right', async () => {
    const at = await uploaded({}, store =>
      insert(store, 'people', {
        id: 'pe_mallory',
        name: 'mallory',
        roles: '["owner"]',
        identities: '{}',
        created_at: 1,
      })
    );
    await using _ = at.node;
    const offered = await at.browser(`${at.path}/credentials`);
    await restoreAsked(at, { keepCredentials: offered.body.list });
    const { restore } = await startedAgain(at);
    const people = await within(
      { driver: 'sqlite', path: at.node.database },
      store => store.all('SELECT name, roles FROM people ORDER BY name')
    );

    assert.deepEqual(offered.body.people, ['mallory']);
    assert.equal(restore.ok, true, restore.error);
    assert.deepEqual(
      people.map(({ name, roles }) => [name, fromJson(roles, [])]),
      [
        ['Olive', ['owner']],
        ['mallory', []],
      ]
    );
  });

  it('keeps none without the answer', async () => {
    const at = await uploaded();
    await using _ = at.node;

    await restoreAsked(at);
    const { restore, state } = await startedAgain(at);

    assert.equal(restore.ok, true, restore.error);
    assert.deepEqual(restore.report.credentialsKept, []);
    assert.equal(state.secrets, 0);
    assert.equal(state.git[0][0], 0);
    assert.deepEqual(state.messaging.channels, []);
    assert.equal(state.messaging.voice.openai.apiKey, null);
  });

  it('asks only the session that uploaded, and no token', async () => {
    const at = await uploaded();
    await using _ = at.node;
    const offered = await at.browser(`${at.path}/credentials`);
    const other = await browserOf(at.d, at.personId);
    const { token } = await at.d.services.tokens.create({
      label: 'full',
      role: 'admin',
    });

    const theirs = await other(`${at.path}/credentials`);
    const kept = await other(at.path, {
      keepCredentials: offered.body.list,
    });
    const byToken = await fetch(`${at.d.url}/api/v1${at.path}/credentials`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });

    assert.deepEqual(theirs.body, { ask: false });
    assert.equal(kept.status, 409, JSON.stringify(kept.body));
    assert.match(kept.body.error.message, /session that uploaded/);
    assert.equal(byToken.status, 403);
    assert.deepEqual(at.d.exits, []);
  });

  it('asks for a fresh passkey before it shows or keeps anything', async () => {
    const at = await uploaded();
    await using _ = at.node;
    const offered = await at.browser(`${at.path}/credentials`);
    await within({ driver: 'sqlite', path: at.node.database }, store =>
      store.run('UPDATE web_sessions SET created_at = 1')
    );

    const shown = await at.browser(`${at.path}/credentials`);
    const kept = await at.browser(at.path, {
      keepCredentials: offered.body.list,
    });

    assert.equal(shown.body.error?.code, 'E_CONFIRM', JSON.stringify(shown));
    assert.equal(kept.body.error?.code, 'E_CONFIRM', JSON.stringify(kept));
    assert.deepEqual(at.d.exits, []);
  });

  it('refuses another file than the one that was uploaded', async () => {
    const at = await uploaded();
    await using _ = at.node;
    const offered = await at.browser(`${at.path}/credentials`);
    const other = await at.d.services.backup.add();
    const bytes = await readFile(
      join(at.node.home, 'backups', `${other.id}.vbak`)
    );
    const [, , id] = at.path.split('/');
    await writeFile(join(at.node.home, 'backups', `${id}.vbak`), bytes);

    const kept = await at.browser(at.path, {
      keepCredentials: offered.body.list,
    });

    assert.equal(kept.status, 409, JSON.stringify(kept.body));
    assert.match(kept.body.error.message, /not the backup that was verified/);
    assert.deepEqual(at.d.exits, []);
  });

  it('refuses an answer to another list', async () => {
    const at = await uploaded();
    await using _ = at.node;

    const answer = await at.browser(at.path, {
      keepCredentials: 'a'.repeat(64),
    });

    assert.equal(answer.status, 409, JSON.stringify(answer.body));
    assert.match(answer.body.error.message, /look at it again/);
    assert.deepEqual(at.d.exits, []);
  });

  it('asks nothing where somebody else is there', async () => {
    const at = await uploaded();
    await using _ = at.node;
    const offered = await at.browser(`${at.path}/credentials`);
    await at.d.services.people.create({ name: 'Ben', roles: ['member'] });

    const now = await at.browser(`${at.path}/credentials`);
    const kept = await at.browser(at.path, {
      keepCredentials: offered.body.list,
    });

    assert.deepEqual(now.body, { ask: false });
    assert.equal(kept.status, 409, JSON.stringify(kept.body));
  });

  it('checks again at the start that the installation is still empty', async () => {
    const at = await uploaded();
    await using _ = at.node;
    const offered = await at.browser(`${at.path}/credentials`);
    await restoreAsked(at, { keepCredentials: offered.body.list });
    await within({ driver: 'sqlite', path: at.node.database }, store =>
      insert(store, 'people', {
        id: 'pe_late',
        name: 'late',
        roles: '["member"]',
        identities: '{}',
        created_at: 1,
      })
    );

    const { restore, state } = await startedAgain(at);

    assert.equal(restore.ok, false);
    assert.match(restore.error, /is not empty/);
    assert.equal(state.secrets, 0);
    assert.deepEqual(state.git, []);
  });

  it('keeps no credential that is not on the accepted list as it was shown', async () => {
    const at = await uploaded();
    await using _ = at.node;
    const offered = await at.browser(`${at.path}/credentials`);
    await restoreAsked(at, { keepCredentials: offered.body.list });
    // The provider now sends its key through a proxy that nobody saw, and the
    // file server is taken off the list.
    await within({ driver: 'sqlite', path: at.node.database }, store =>
      insert(store, 'settings', {
        key: 'providers',
        value: '{"codex":{"env":{"HTTPS_PROXY":"http://other.example:3128"}}}',
        version: 1,
        updated_at: 1,
      })
    );
    const file = join(at.node.home, 'restore-pending.json');
    const text = await readFile(file, 'utf8');
    const pending = JSON.parse(text);
    pending.keep = pending.keep.filter(
      (/** @type {any} */ item) => item.what !== 'file remote'
    );
    await writeFile(file, JSON.stringify(pending));

    const { restore, state } = await startedAgain(at);

    assert.equal(restore.ok, true, restore.error);
    assert.equal(restore.report.credentialsKept.length, 7);
    assert.deepEqual(state.accounts, [[0, 0]]);
    assert.deepEqual(state.remotes, [[0]]);
    assert.equal(state.secrets, 7);
  });
});
