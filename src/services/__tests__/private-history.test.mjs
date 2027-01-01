import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { it } from 'node:test';

import { STALE_AFTER_MS } from '#cluster/constants.mjs';
import { createLogger } from '#core/logger.mjs';
import { createSecrets } from '#core/secrets.mjs';
import { prepareStore } from '#src/start-store.mjs';
import { SQLITE_READERS } from '#store/constants.mjs';
import { openStore } from '#store/index.mjs';
import { migrate } from '#store/migrate.mjs';
import { MIGRATIONS } from '#store/migrations/index.mjs';
import { readForPage } from '#store/page-reads.mjs';
import {
  everyColumn,
  nodeWithOtherKey,
  owner,
  privateChat,
} from '#test/private-chat.mjs';
import { createTestServices, TEST_KEY } from '#test/services.mjs';
import { createTestStore, DRIVERS } from '#test/stores.mjs';
import { tempDirectory } from '#test/temp.mjs';

import { SEALED_MARKER, WIPE_WAIT_MS } from '../constants.mjs';
import { createServices } from '../index.mjs';
import { markNewStore } from '../private-history.mjs';

/** @import { Secrets } from '#core/types.d.ts' */
/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Person, Services } from '../types.d.ts' */

const CANARY = 'canary-5b02e8';

/**
 * @param {TestServices} t - The database to share
 * @param {{ secrets?: Secrets, nodeId?: string,
 * log?: ReturnType<typeof createLogger> }} [options] - What differs
 * @returns {Services} A node on it, as one that just started
 */
const startedNode = (
  t,
  { secrets = createSecrets(TEST_KEY), nodeId = t.nodeId, log } = {}
) =>
  createServices({
    store: t.store,
    events: t.events,
    log: log ?? createLogger({ level: 'silent' }),
    clock: t.clock,
    secrets,
    paths: t.paths,
    nodeId,
  });

/**
 * Chats as a release before sealing wrote them: a node with another key writes
 * every text plain.
 *
 * @param {TestServices} t - Services, whose node takes the chat key
 * @param {string[]} names - Who chats, each with every kind of text
 * @returns {Promise<{ old: Services, chats: { person: Person,
 * made: Awaited<ReturnType<typeof privateChat>> }[] }>} The old node and what
 * it wrote
 */
const oldChats = async (t, names) => {
  await t.services.privateText.claim({ keyCreated: false });
  const old = nodeWithOtherKey(t);
  await old.privateText.claim({ keyCreated: false });
  const chats = [];
  for (const name of names) {
    const person = await old.people.create({ ...owner, name });
    // Text that a careless rewrite could lose or change.
    const words = `${CANARY} ${name} é 😀 ${SEALED_MARKER}`;
    await old.webChat.changeConversation(person.id, {
      action: 'rename',
      conversationId: 'main',
      title: `${words} main`,
    });
    const made = await privateChat(old, person, words);
    chats.push({ person, made });
  }

  return { old, chats };
};

/**
 * @param {Services} services - The node that reads
 * @param {Awaited<ReturnType<typeof oldChats>>['chats']} chats - What to read
 * @returns {Promise<unknown>} Every text a person or the orchestrator sees
 */
const seen = async (services, chats) => {
  const { requests, webChat, privateText } = services;
  const all = [];
  for (const { person, made } of chats) {
    const request = await requests.get(made.request.id);
    const messages = await webChat.list(person.id);
    const conversations = await webChat.conversations(person.id);
    const upload = await webChat.upload(person.id, made.upload.id);
    const last = await privateText.lastDm(`wa:${person.id}`);
    all.push({
      text: request.text,
      replies: request.replies?.map(reply => reply.text),
      messages: messages.map(({ text, parts }) => ({ text, parts })),
      conversations,
      upload: upload?.original,
      last,
    });
  }

  return all;
};

/**
 * @param {TestServices} t - Services
 * @returns {Promise<boolean>} Whether a stored column holds private words
 */
const holdsWords = async t => {
  const columns = await everyColumn(t.store);

  return columns.includes(CANARY);
};

/**
 * @param {TestServices} t - Services on SQLite
 * @returns {Promise<boolean>} Whether the database or its log holds them
 */
const filesHoldWords = async t => {
  const database = await readFile(String(t.storePath));
  const log = await readFile(`${t.storePath}-wal`);

  return database.includes(CANARY) || log.includes(CANARY);
};

/**
 * @param {TestServices} t - Services
 * @returns {Promise<unknown>} Whether the freed space was wiped
 */
const wiped = t => t.services.kv.get('private-text', 'wiped');

for (const driver of DRIVERS) {
  it(`seals every kind of old private text, one row at a time (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { old, chats } = await oldChats(t, ['Ana', 'Bea']);
    const before = await seen(old, chats);
    const kept = await t.store.all(
      "SELECT key, updated_at FROM kv WHERE namespace = 'messaging-dm-last' ORDER BY key"
    );
    const plain = await holdsWords(t);
    assert.equal(plain, true);

    const done = await t.services.privateText.sealHistory({ batch: 1 });

    assert.equal(done, true);
    const left = await holdsWords(t);
    assert.equal(left, false);
    const after = await seen(t.services, chats);
    assert.deepEqual(after, before);
    const ages = await t.store.all(
      "SELECT key, updated_at FROM kv WHERE namespace = 'messaging-dm-last' ORDER BY key"
    );
    assert.deepEqual(ages, kept);
  });

  it(`leaves what is not a private chat plain when it seals (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    await t.services.privateText.claim({ keyCreated: false });
    const { requests, webChat, people } = t.services;
    const person = await people.create(owner);
    const request = await requests.post({
      text: 'group question',
      source: 'chat',
      chatKind: 'group',
      fromLabel: 'Ana',
    });
    await requests.reply(request.id, 'group answer', { by: 'orchestrator' });
    await webChat.append({
      personId: person.id,
      direction: 'out',
      kind: 'text',
      text: 'a command answer',
    });

    await t.services.privateText.sealHistory();

    const rows = await t.store.all(
      `SELECT text, text_sealed FROM requests
       UNION ALL SELECT text, text_sealed FROM replies
       UNION ALL SELECT text, text_sealed FROM web_chat_messages`
    );
    assert.deepEqual(
      rows.map(row => [row.text, row.text_sealed]),
      [
        ['group question', null],
        ['group answer', null],
        ['a command answer', null],
      ]
    );
  });

  it(`goes on where it was stopped, and keeps what was cleared meanwhile (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { old, chats } = await oldChats(t, ['Ana', 'Bea']);
    const [ana, bea] = chats;
    assert.ok(ana && bea);
    const real = createSecrets(TEST_KEY);
    let seals = 3;
    const stopping = startedNode(t, {
      secrets: {
        ...real,
        sealToString: (text, aad) => {
          if (seals-- === 0) {
            throw new Error('stopped here');
          }

          return real.sealToString(text, aad);
        },
      },
    });
    await stopping.privateText.claim({ keyCreated: false });
    const before = await seen(old, chats);

    await assert.rejects(
      stopping.privateText.sealHistory({ batch: 1 }),
      /stopped here/
    );

    const partly = await holdsWords(t);
    assert.equal(partly, true);
    const midway = await seen(t.services, chats);
    assert.deepEqual(midway, before);
    await t.services.webChat.changeConversation(bea.person.id, {
      action: 'clear',
      conversationId: bea.made.conversationId,
    });
    const cleared = await seen(t.services, chats);

    const done = await t.services.privateText.sealHistory({ batch: 1 });

    assert.equal(done, true);
    const left = await holdsWords(t);
    assert.equal(left, false);
    const after = await seen(t.services, chats);
    assert.deepEqual(after, cleared);
    const gone = await t.store.all(
      'SELECT text, text_sealed FROM web_chat_messages WHERE cleared = 1'
    );
    assert.ok(gone.length > 0);
    assert.ok(gone.every(row => row.text === '' && row.text_sealed === null));
  });

  it(`takes what an older release wrote over sealed rows (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { old, chats } = await oldChats(t, ['Ana']);
    const [ana] = chats;
    assert.ok(ana);
    await t.services.privateText.sealHistory();
    const personId = ana.person.id;
    await old.requests.post({
      text: `${CANARY} inserted`,
      source: 'chat',
      chatKind: 'dm',
      personId,
      fromLabel: 'Ana',
    });
    // Its clear and rename leave the sealed columns as they are.
    await t.store.run(
      "UPDATE web_chat_messages SET cleared = 1, text = '', parts = '[]' WHERE conversation_id = ?",
      [ana.made.conversationId]
    );
    await t.store.run(
      "UPDATE web_chat_conversations SET title = ? WHERE person_id = ? AND id = 'main'",
      [`${CANARY} new name`, personId]
    );
    const before = await seen(t.services, chats);
    const restarted = startedNode(t);
    await restarted.privateText.claim({ keyCreated: false });

    const done = await restarted.privateText.sealHistory();

    assert.equal(done, true);
    const left = await holdsWords(t);
    assert.equal(left, false);
    const after = await seen(restarted, chats);
    assert.deepEqual(after, before);
    const emptied = await t.store.all(
      "SELECT text_sealed FROM web_chat_messages WHERE text = ''"
    );
    assert.ok(emptied.length > 0);
    assert.ok(emptied.every(row => row.text_sealed === null));
    const inserted = await t.store.all(
      'SELECT id FROM requests WHERE text_sealed IS NOT NULL'
    );
    assert.equal(inserted.length, 2);
  });

  it(`drops leftovers but seals nothing on a node with another key (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { old, chats } = await oldChats(t, ['Ana']);
    await t.store.run(
      "UPDATE web_chat_messages SET text_sealed = 'left over' WHERE direction = 'in'"
    );
    const before = await seen(old, chats);

    const done = await old.privateText.sealHistory();

    assert.equal(done, false);
    const sealed = await t.store.all(
      'SELECT id FROM web_chat_messages WHERE text_sealed IS NOT NULL'
    );
    assert.deepEqual(sealed, []);
    const after = await seen(old, chats);
    assert.deepEqual(after, before);
  });

  it(`waits until every live node can read what it seals (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    await oldChats(t, ['Ana']);
    /**
     * @param {string} id - The node
     * @param {'member' | 'satellite'} [role] - Its role
     * @returns {Promise<unknown>} Its registration, as at a start
     */
    const register = (id, role = 'member') => {
      t.clock.advance(1);

      return t.services.nodes.register({ id, name: id, role, version: '1' });
    };
    /** @type {{ nodes: string[] }[]} */
    const warnings = [];
    const log = createLogger({
      level: 'warn',
      destination: { write: line => warnings.push(JSON.parse(line)) },
    });
    const node = startedNode(t, { log });
    await register('remote', 'satellite');
    await register('second');

    const unknown = await node.privateText.sealHistory();
    const again = await node.privateText.sealHistory();
    assert.deepEqual([unknown, again], [false, false]);
    assert.deepEqual(
      warnings.map(warning => warning.nodes),
      [['second']]
    );

    const second = startedNode(t, { nodeId: 'second' });
    await second.privateText.claim({ keyCreated: false });
    await register('second');
    const restarted = await node.privateText.sealHistory();
    assert.equal(restarted, false);
    const untouched = await holdsWords(t);
    assert.equal(untouched, true);

    await second.privateText.claim({ keyCreated: false });
    const done = await node.privateText.sealHistory();
    assert.equal(done, true);
  });

  it(`does not wait for a node that stopped (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    await oldChats(t, ['Ana']);
    await t.services.nodes.register({
      id: 'gone',
      name: 'gone',
      role: 'member',
      version: '1',
    });
    const early = await t.services.privateText.sealHistory();
    assert.equal(early, false);

    t.clock.advance(STALE_AFTER_MS + 1);
    const done = await t.services.privateText.sealHistory();

    assert.equal(done, true);
    const left = await holdsWords(t);
    assert.equal(left, false);
  });
}

/**
 * Old rows, short and long enough for pages of their own, in a database that
 * does not blank what it frees, as SQLite does by default.
 *
 * @returns {Promise<TestServices>} The services
 */
const plainFiles = async () => {
  const t = await createTestServices();
  await t.store.exec('PRAGMA secure_delete = OFF');
  const { old } = await oldChats(t, ['Ana']);
  await old.requests.post({
    text: `${CANARY} ${'long '.repeat(8000)}${CANARY}`,
    source: 'chat',
    chatKind: 'dm',
    fromLabel: 'Ana',
  });

  return t;
};

it('leaves no old plain text in the database file or its log', async () => {
  await using t = await plainFiles();
  const before = await filesHoldWords(t);
  assert.equal(before, true);

  await t.services.privateText.sealHistory();

  const after = await filesHoldWords(t);
  assert.equal(after, false);
  const flag = await wiped(t);
  assert.equal(flag, true);
});

it('seals and wipes beside pages that read on the threads of a daemon', async () => {
  await using t = await plainFiles();
  const store = openStore({
    driver: 'sqlite',
    path: String(t.storePath),
    readers: SQLITE_READERS,
  });
  try {
    const node = startedNode({ ...t, store });
    await node.privateText.claim({ keyCreated: false });
    const [person] = await node.people.list();
    /** @returns {Promise<string[]>} The chat as a page shows it */
    const page = () =>
      readForPage(async () => {
        const messages = await node.webChat.list(String(person?.id));

        return messages.map(({ text }) => text);
      });
    const before = await page();
    const state = { sealing: true };
    const sealed = (async () => {
      try {
        const all = await node.privateText.sealHistory({ batch: 1 });

        return all;
      } finally {
        state.sealing = false;
      }
    })();
    /** @type {string[][]} */
    const during = [];
    while (state.sealing) {
      const texts = await page();
      during.push(texts);
    }
    const done = await sealed;
    const after = await page();

    assert.equal(done, true);
    assert.ok(before.some(text => text.includes(CANARY)));
    assert.ok(during.length > 1, `only ${during.length} pages meanwhile`);
    for (const texts of [...during, after]) {
      assert.deepEqual(texts, before);
    }
    const left = await filesHoldWords(t);
    assert.equal(left, false);
    const flag = await wiped(t);
    assert.equal(flag, true);
  } finally {
    await store.close();
  }
});

it('wipes on the next pass what a reader of the file kept it from', async () => {
  await using t = await plainFiles();
  const reader = new DatabaseSync(String(t.storePath));
  reader.exec('BEGIN');
  reader.prepare('SELECT COUNT(*) FROM requests').get();

  const done = await t.services.privateText.sealHistory();
  reader.close();

  assert.equal(done, false);
  const flag = await wiped(t);
  assert.equal(flag, false);

  const again = await t.services.privateText.sealHistory();

  assert.equal(again, true);
  const left = await filesHoldWords(t);
  assert.equal(left, false);
  const after = await wiped(t);
  assert.equal(after, true);
});

it('wipes what was cleared before there was anything to seal', async () => {
  await using t = await createTestServices();
  await t.store.exec('PRAGMA secure_delete = OFF');
  await t.services.privateText.claim({ keyCreated: false });
  const old = nodeWithOtherKey(t);
  await old.privateText.claim({ keyCreated: false });
  const person = await old.people.create(owner);
  await old.webChat.post({
    personId: person.id,
    conversationId: 'main',
    text: `${CANARY} ${'long '.repeat(8000)}${CANARY}`,
    uploadIds: [],
  });
  await old.webChat.changeConversation(person.id, {
    action: 'clear',
    conversationId: 'main',
  });
  const stored = await holdsWords(t);
  assert.equal(stored, false);
  const before = await filesHoldWords(t);
  assert.equal(before, true);

  await t.services.privateText.sealHistory();

  const after = await filesHoldWords(t);
  assert.equal(after, false);
});

it('empties the log that a failed rewrite of the file leaves', async () => {
  await using t = await plainFiles();
  // As on a full disk: the rewrite has written its log when it fails.
  const failing = startedNode({
    ...t,
    store: {
      ...t.store,
      exec: async sql => {
        await t.store.exec(sql);
        if (sql === 'VACUUM') {
          throw new Error('disk I/O error');
        }
      },
    },
  });
  await failing.privateText.claim({ keyCreated: false });

  const done = await failing.privateText.sealHistory();

  assert.equal(done, true);
  const log = await stat(`${t.storePath}-wal`);
  assert.equal(log.size, 0);
  const flag = await wiped(t);
  assert.equal(flag, false);
});

/**
 * @param {TestServices} t - Services
 * @returns {Promise<(state: 'running' | 'succeeded') => Promise<unknown>>}
 * Moves the one job of the store, which starts as running
 */
const oneJob = async t => {
  const project = await t.services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://github.com/example/demo.git',
  });
  /**
   * @param {'running' | 'succeeded'} state - How the job is now
   * @returns {Promise<unknown>} Its row, written
   */
  const set = state =>
    t.store.run(
      `INSERT INTO jobs (id, project_id, title, prompt, kind, provider, mode,
         priority, rank, state, max_attempts, created_by, created_at, updated_at)
       VALUES ('j_one', ?, 'x', 'x', 'agent', 'claude', 'rw', 0, 0, ?, 1, 'test', 1, 1)
       ON CONFLICT (id) DO UPDATE SET state = excluded.state`,
      [project.id, state]
    );
  await set('running');

  return set;
};

it('rewrites the file only once no job runs', async () => {
  await using t = await plainFiles();
  const job = await oneJob(t);

  const busy = await t.services.privateText.sealHistory();
  t.clock.advance(WIPE_WAIT_MS - 1);
  const still = await t.services.privateText.sealHistory();

  assert.deepEqual([busy, still], [false, false]);
  const kept = await filesHoldWords(t);
  assert.equal(kept, true);

  await job('succeeded');
  const done = await t.services.privateText.sealHistory();

  assert.equal(done, true);
  const left = await filesHoldWords(t);
  assert.equal(left, false);
});

it('only tries the rewrite again while it waits for jobs', async () => {
  await using t = await plainFiles();
  const job = await oneJob(t);
  /** @type {string[]} */
  const said = [];
  let transactions = 0;
  const node = startedNode(
    {
      ...t,
      store: {
        ...t.store,
        tx: (fn, limits) => {
          transactions += 1;

          return t.store.tx(fn, limits);
        },
      },
    },
    {
      log: createLogger({
        level: 'info',
        destination: { write: line => said.push(JSON.parse(line).msg) },
      }),
    }
  );
  await node.privateText.claim({ keyCreated: false });
  await node.privateText.sealHistory();
  transactions = 0;

  const waiting = await node.privateText.sealHistory();

  assert.deepEqual([waiting, transactions], [false, 0]);
  await job('succeeded');
  const done = await node.privateText.sealHistory();
  assert.equal(done, true);
  // The rewrite holds up far more than writes, and says so.
  const warned = said.filter(msg => msg.includes('most requests wait'));
  assert.equal(warned.length, 1);
});

it('rewrites the file after a day even when jobs never stop', async () => {
  await using t = await plainFiles();
  await oneJob(t);
  const first = await t.services.privateText.sealHistory();
  assert.equal(first, false);

  t.clock.advance(WIPE_WAIT_MS);
  const done = await t.services.privateText.sealHistory();

  assert.equal(done, true);
  const left = await filesHoldWords(t);
  assert.equal(left, false);
});

it('marks only a database that was just created as wiped', async () => {
  await using temp = await tempDirectory('vsp-wiped-');
  await using fresh = await createTestStore('sqlite', { migrate: false });
  // As a daemon's start does it.
  await prepareStore(
    fresh.store,
    null,
    createLogger({ level: 'silent' }),
    /** @type {Parameters<typeof prepareStore>[3]} */ (
      /** @type {unknown} */ ({
        config: { store: { driver: 'sqlite' } },
        paths: { home: temp.path },
      })
    )
  );
  await using old = await createTestStore('sqlite', { migrate: false });
  await migrate(old.store, { migrations: MIGRATIONS.slice(0, -1) });
  const upgraded = await migrate(old.store);
  await markNewStore(old.store, upgraded);

  const flags = [];
  for (const { store } of [fresh, old]) {
    const row = await store.get("SELECT value FROM kv WHERE key = 'wiped'");
    flags.push(row?.value);
  }

  assert.deepEqual(flags, ['true', undefined]);
});
