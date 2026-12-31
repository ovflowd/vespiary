import assert from 'node:assert/strict';
import { mkdtempDisposable, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { createSecrets } from '#core/secrets.mjs';
import { createTestServices, TEST_KEY } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { SEALED_MARKER, UNREADABLE } from '../constants.mjs';
import { createServices } from '../index.mjs';
import { openColumn } from '../private-text.mjs';

/** @import { Store } from '#store/types.d.ts' */
/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Person, Services } from '../types.d.ts' */

const CANARY = 'canary-9d41c7';
const OTHER_KEY = Buffer.alloc(32, 9);
const owner = { name: 'Ana', roles: [/** @type {const} */ ('owner')] };

/**
 * @param {TestServices} t - The database to share
 * @returns {Services} A second node on it, with another master key
 */
const nodeWithOtherKey = t =>
  createServices({
    store: t.store,
    events: t.events,
    log: createLogger({ level: 'silent' }),
    clock: t.clock,
    secrets: createSecrets(OTHER_KEY),
    paths: t.paths,
    nodeId: t.nodeId,
  });

/**
 * A private chat with every kind of sealed text: an upload, a message in a
 * conversation named after it, a request, a follow-up, an answer and a rename.
 *
 * @param {Services} services - The node
 * @param {Person} person - Who chats
 * @param {string} words - What every text starts with
 * @returns {Promise<{ request: { id: string }, upload: { id: string },
 * conversationId: string }>} What it made
 */
const privateChat = async (services, person, words) => {
  const { webChat, requests } = services;
  const personId = person.id;
  const upload = await webChat.addUpload({
    personId,
    kind: 'file',
    path: `${personId}.one`,
    mime: 'text/plain',
    size: 1,
    original: `${words} file.txt`,
  });
  const { id: conversationId } = await webChat.changeConversation(personId, {
    action: 'create',
  });
  const { message } = await webChat.post({
    personId,
    conversationId,
    text: `${words} asked`,
    uploadIds: [upload.id],
  });
  const request = await requests.post({
    text: `${words} asked`,
    source: 'chat',
    channelId: 'web',
    chatKind: 'dm',
    chatId: personId,
    personId,
    fromLabel: person.name,
  });
  await webChat.linkRequest(personId, message.id, request.id);
  await requests.reply(request.id, `${words} more`, {
    by: person.name,
    personId,
  });
  await webChat.changeConversation(personId, {
    action: 'create',
    title: `${words} named`,
  });
  await webChat.changeConversation(personId, {
    action: 'rename',
    conversationId,
    title: `${words} renamed`,
  });
  // The orchestrator is told of the follow-up once before it may answer.
  await requests.reply(request.id, `${words} answered`, {
    by: 'orchestrator',
  });
  await webChat.append({
    personId,
    sourceMessageId: String(message.id),
    requestId: request.id,
    direction: 'out',
    kind: 'text',
    text: `${words} answered`,
  });
  await services.privateText.rememberDm(`wa:${personId}`, {
    at: 1,
    kind: 'info',
    text: `${words} sent`,
  });

  return { request, upload, conversationId };
};

/**
 * @param {Store} store - The database
 * @returns {Promise<string>} Every value of every column of every table
 */
const everyColumn = async store => {
  const tables = await store.all(
    store.driver === 'postgres'
      ? 'SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema()'
      : "SELECT name FROM sqlite_master WHERE type = 'table'"
  );
  const values = [];
  for (const { name } of tables) {
    const rows = await store.all(`SELECT * FROM ${name}`);
    values.push(
      ...rows.flatMap(row =>
        Object.values(row).map(value =>
          value instanceof Uint8Array
            ? Buffer.from(value).toString('latin1')
            : JSON.stringify(value)
        )
      )
    );
  }

  return values.join('\n');
};

/**
 * @param {Store} store - A SQLite store
 * @returns {Promise<Buffer>} The bytes of a backup of it
 */
const backupBytes = async store => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vespiary-bak-'));
  const file = join(dir.path, 'backup.db');
  await store.backup(file);
  const bytes = await readFile(file);

  return bytes;
};

for (const driver of DRIVERS) {
  it(`keeps the words of a private chat out of the database (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const person = await t.services.people.create(owner);
    const made = await privateChat(t.services, person, CANARY);

    const columns = await everyColumn(t.store);
    assert.equal(columns.includes(CANARY), false);
    if (driver === 'sqlite') {
      const bytes = await backupBytes(t.store);
      assert.equal(bytes.includes(CANARY), false);
    }

    const request = await t.services.requests.get(made.request.id);
    assert.equal(request.title, 'Private chat');
    assert.equal(request.text, `${CANARY} asked`);
    assert.deepEqual(
      request.replies?.map(reply => reply.text),
      [`${CANARY} more`, `${CANARY} answered`]
    );
    const messages = await t.services.webChat.list(person.id);
    assert.deepEqual(
      messages.map(message => message.text),
      [`${CANARY} asked`, `${CANARY} more`, `${CANARY} answered`]
    );
    assert.deepEqual(
      messages[0]?.parts.map(part => 'name' in part && part.name),
      [`${CANARY} file.txt`]
    );
    const chats = await t.services.webChat.conversations(person.id);
    const titles = new Set(chats.map(chat => chat.title));
    assert.ok(titles.has(`${CANARY} named`));
    assert.ok(titles.has(`${CANARY} renamed`));
    const upload = await t.services.webChat.upload(person.id, made.upload.id);
    assert.equal(upload?.original, `${CANARY} file.txt`);
    const next = await t.services.webChat.post({
      personId: person.id,
      conversationId: made.conversationId,
      text: 'and then?',
      uploadIds: [],
    });
    const context = await t.services.webChat.chatContext(
      person.id,
      String(next.message.id)
    );
    assert.equal(context?.text, `${CANARY} answered`);
    const last = await t.services.privateText.lastDm(`wa:${person.id}`);
    assert.deepEqual(last, { at: 1, kind: 'info', text: `${CANARY} sent` });

    await t.services.webChat.changeConversation(person.id, {
      action: 'clear',
      conversationId: made.conversationId,
    });
    const left = await t.store.all(
      'SELECT text_sealed FROM web_chat_messages WHERE cleared <> 0'
    );
    assert.ok(left.length > 0);
    assert.ok(left.every(row => row.text_sealed === null));
  });

  it(`leaves what is not a private chat plain (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { requests } = t.services;
    const request = await requests.post({
      text: 'group question',
      source: 'chat',
      chatKind: 'group',
      fromLabel: 'Ana',
    });
    await requests.reply(request.id, 'group answer', { by: 'orchestrator' });

    const row = await t.store.get('SELECT text, text_sealed FROM requests');
    assert.deepEqual([row?.text, row?.text_sealed], ['group question', null]);
    const answer = await t.store.get('SELECT text, text_sealed FROM replies');
    assert.deepEqual(
      [answer?.text, answer?.text_sealed],
      ['group answer', null]
    );
  });

  it(`reads typed markers and sealed forms back as typed (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { requests } = t.services;
    for (const chatKind of /** @type {const} */ (['dm', 'group'])) {
      for (const text of [SEALED_MARKER, 'v1.aaaa.bbbb.cccc']) {
        const request = await requests.post({
          text,
          source: 'chat',
          chatKind,
          fromLabel: 'Ana',
        });
        const read = await requests.get(request.id);
        assert.equal(read.text, text);
      }
    }
  });

  it(`gives the chat key to the first node only (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const first = t.services.privateText;
    const own = createSecrets(TEST_KEY).keyId;
    const other = nodeWithOtherKey(t).privateText;
    const theirs = createSecrets(OTHER_KEY).keyId;

    const claimed = await first.claim({ keyCreated: true });
    assert.deepEqual(claimed, {
      ok: true,
      stored: own,
      own,
    });
    const refused = await other.claim({ keyCreated: false });
    assert.deepEqual(refused, {
      ok: false,
      stored: own,
      own: theirs,
    });
    assert.equal(other.locked(), true);
    assert.equal(first.locked(), false);
  });

  /** What says that a key is not the one the database was written with. */
  const witnesses = /** @type {const} */ ({
    /** @param {TestServices} t - Services
     * @returns {Promise<unknown>} The write */
    'a stored secret': t =>
      t.services.secrets.create({ kind: 'test', value: 'stored' }),
    /** @param {TestServices} t - Services */
    'the newest memory': async t => {
      const { nonce, ciphertext, tag } = createSecrets(TEST_KEY).seal(
        '{}',
        'memory:m_1'
      );
      await t.store.run(
        `INSERT INTO memories (id, scope, nonce, ciphertext, tag, source, author, status, pinned, created_at, updated_at)
         VALUES ('m_1', 'shared', ?, ?, ?, 'person', 'Ana', 'active', 0, 1, 1)`,
        [nonce, ciphertext, tag]
      );
    },
    /** @param {TestServices} t - Services
     * @returns {Promise<unknown>} The write */
    'a sealed value': t =>
      t.services.kv.set('test', 'one', { value: 1 }, { encrypt: true }),
  });

  for (const [what, write] of Object.entries(witnesses)) {
    it(`claims no chat key that does not open ${what} (${driver})`, async () => {
      await using t = await createTestServices({ driver });
      await write(t);
      const other = nodeWithOtherKey(t).privateText;

      const claimed = await other.claim({ keyCreated: false });
      assert.deepEqual([claimed.ok, claimed.stored], [false, null]);
      const right = await t.services.privateText.claim({ keyCreated: false });
      assert.equal(right.ok, true);
    });
  }

  it(`claims no chat key that was just made beside old chats (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const person = await t.services.people.create(owner);
    await privateChat(t.services, person, 'old');
    await t.store.run("DELETE FROM kv WHERE value LIKE 'sealed:%'");
    const other = nodeWithOtherKey(t).privateText;

    const claimed = await other.claim({ keyCreated: true });
    assert.deepEqual([claimed.ok, claimed.stored], [false, null]);
    // The next start reads the same key from its file.
    const restarted = await other.claim({ keyCreated: false });
    assert.deepEqual([restarted.ok, restarted.stored], [false, null]);
    const original = await t.services.privateText.claim({ keyCreated: false });
    assert.equal(original.ok, true);
  });

  it(`drops the sealed text of a message it keeps past its retention (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const person = await t.services.people.create(owner);
    await privateChat(t.services, person, 'old');
    const before = t.clock.now() + 1;

    await t.services.webChat.prune({ before, pendingBefore: before });

    const kept = await t.store.all(
      'SELECT text, text_sealed FROM web_chat_messages WHERE cleared = 2'
    );
    assert.ok(kept.length > 0);
    assert.ok(kept.every(row => row.text === '' && row.text_sealed === null));
  });

  it(`shows the notice and writes plain text on a node with another key (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const person = await t.services.people.create(owner);
    const made = await privateChat(t.services, person, 'sealed');
    await t.services.privateText.claim({ keyCreated: false });
    const other = nodeWithOtherKey(t);
    await other.privateText.claim({ keyCreated: false });

    const request = await other.requests.get(made.request.id);
    assert.equal(request.text, UNREADABLE);
    assert.ok(request.replies?.every(reply => reply.text === UNREADABLE));
    const listed = await other.requests.list();
    assert.equal(listed.length, 1);
    const messages = await other.webChat.list(person.id);
    assert.ok(messages.every(message => message.text === UNREADABLE));
    assert.deepEqual(
      messages[0]?.parts.map(part => 'name' in part && part.name),
      ['']
    );
    const chats = await other.webChat.conversations(person.id);
    assert.ok(chats.some(chat => chat.title === UNREADABLE));
    const upload = await other.webChat.upload(person.id, made.upload.id);
    assert.equal(upload?.original, '');
    const last = await other.privateText.lastDm(`wa:${person.id}`);
    assert.equal(last?.text, '');

    const written = await other.requests.post({
      text: 'written plain',
      source: 'chat',
      chatKind: 'dm',
      personId: person.id,
      fromLabel: person.name,
    });
    const row = await t.store.get(
      'SELECT text, text_sealed FROM requests WHERE id = ?',
      [written.id]
    );
    assert.deepEqual([row?.text, row?.text_sealed], ['written plain', null]);
    const read = await t.services.requests.get(written.id);
    assert.equal(read.text, 'written plain');
  });
}

it('takes a plain write of an older release over the sealed value left behind', () => {
  const secrets = createSecrets(TEST_KEY);
  const sealed = secrets.sealToString('before', 'chat:p');

  assert.equal(openColumn(secrets, 'after', sealed, 'chat:p'), 'after');
  assert.equal(openColumn(secrets, SEALED_MARKER, sealed, 'chat:p'), 'before');
  assert.equal(openColumn(secrets, SEALED_MARKER, sealed, 'chat:q'), null);
});
