import { createLogger } from '#core/logger.mjs';
import { createSecrets } from '#core/secrets.mjs';
import { createServices } from '#services/index.mjs';

/** @import { Store } from '#store/types.d.ts' */
/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Person, Services } from '#services/types.d.ts' */

/** A master key that is not the one of the test services. */
export const OTHER_KEY = Buffer.alloc(32, 9);

/** Who the private chat is of. */
export const owner = {
  name: 'Ana',
  roles: [/** @type {const} */ ('owner')],
};

/**
 * @param {TestServices} t - The database to share
 * @returns {Services} A second node on it, with another master key
 */
export const nodeWithOtherKey = t =>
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
export const privateChat = async (services, person, words) => {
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
export const everyColumn = async store => {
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
