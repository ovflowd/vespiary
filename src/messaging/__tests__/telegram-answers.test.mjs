import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { json } from 'node:stream/consumers';
import { it } from 'node:test';

import { startTestDaemon } from '#test/daemon.mjs';
import { createProven } from '#test/proven.mjs';
import { acknowledge } from '#test/terms.mjs';
import { waitUntil } from '#test/wait.mjs';

import { createMessagingModule } from '../index.mjs';
import { bare } from './delivery-helpers.mjs';

/** @import { AddressInfo } from 'node:net' */

const ALICE = { id: 4242, is_bot: false, first_name: 'Alice' };
const CHAT = { id: ALICE.id, type: 'private', first_name: 'Alice' };
const BOT = { id: 999, is_bot: true, first_name: 'V', username: 'v_bot' };

/**
 * A Bot API server on loopback: it hands out updates and keeps what is sent.
 * @returns
 * {Promise<{ sent: any[]; url: string; push: (fields: Record<string, unknown>) => number; say: (fields: Record<string, unknown>) => void; close: () => Promise<void>; }>}
 */
async function startBotApi() {
  /** @type {any[]} */
  const sent = [];
  /** @type {any[]} */
  const updates = [];
  let lastId = 100;
  const nextId = () => ++lastId;
  const server = createServer(async (request, response) => {
    /** @type {any} */
    const body = await json(request).catch(() => ({}));
    const method = request.url?.split('/').at(-1);
    /** @type {any} */
    let result = true;
    if (method === 'getMe') {
      result = BOT;
    } else if (method === 'getUpdates') {
      const waiting = () =>
        updates.filter(update => update.update_id >= (body.offset ?? 0));
      if (waiting().length === 0) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      result = waiting();
    } else if (method === 'sendMessage') {
      const message = { message_id: nextId(), date: 1, chat: CHAT };
      sent.push({ ...message, text: body.text });
      result = message;
    }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ ok: true, result }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = /** @type {AddressInfo} */ (server.address());

  return {
    sent,
    url: `http://127.0.0.1:${port}`,
    /**
     * @param {Record<string, unknown>} fields
     * @returns {number}
     */
    push: fields => updates.push({ update_id: updates.length + 1, ...fields }),
    /**
     * @this {{ push: (fields: Record<string, unknown>) => number }}
     * @param {Record<string, unknown>} fields
     */
    say(fields) {
      this.push({
        message: {
          message_id: nextId(),
          date: 1_765_000_000,
          chat: CHAT,
          from: ALICE,
          ...fields,
        },
      });
    },
    close: async () => {
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    },
  };
}

it('takes from Telegram only the words and the bare answers of the sender', async t => {
  const api = await startBotApi();
  t.after(() => api.close());
  const messaging = createMessagingModule({ intervals: { outboxMs: 20 } });
  const daemon = await startTestDaemon({ modules: [messaging] });
  t.after(() => daemon.stop());
  const { services } = daemon;
  await createProven(services, {
    name: 'Alice',
    roles: ['owner'],
    identities: { telegram: [String(ALICE.id)] },
  });
  const terms = await acknowledge(daemon, 'telegram');
  const added = await daemon.adminFetch('/api/v1/messaging/channels', {
    method: 'POST',
    body: {
      ...terms,
      id: 'tg',
      platform: 'telegram',
      dm: true,
      options: { apiRoot: api.url },
      secrets: { botToken: '123:abc' },
    },
  });
  assert.equal(added.status, 201);
  await waitUntil(
    () => messaging.hub()?.runtime('tg')?.status.status === 'connected'
  );

  const approval = await services.approvals.create({
    kind: 'deploy',
    summary: 'Deploy',
    requestedBy: 'token:job',
  });
  const { ref } = approval;
  await waitUntil(() => api.sent.some(({ text }) => text.includes(ref)));
  const card = api.sent.find(({ text }) => text.includes(ref));

  /**
   * Sends a message and waits for the bot's answer to it.
   * @param {Record<string, unknown>} fields
   * @param {RegExp} answer
   */
  const answered = async (fields, answer) => {
    const before = api.sent.length;
    api.say(fields);
    await waitUntil(() => api.sent.length > before);
    assert.match(bare(api.sent.at(-1).text), answer);
    const { state } = await services.approvals.get(ref);
    assert.equal(state, 'pending');
  };
  const origin = {
    forward_origin: {
      type: 'user',
      date: 1,
      sender_user: { id: 666, is_bot: false, first_name: 'Mallory' },
    },
  };
  const forwarded = /nothing in it was run or decided/;
  await answered({ ...origin, text: `yes ${ref}` }, forwarded);
  await answered({ ...origin, text: '/trust 666 Mallory owner' }, forwarded);
  const mallory = await services.people.findByIdentity('telegram', '666');
  assert.equal(mallory, null);
  await answered({ text: `ok, what does ${ref} do?` }, /^Not decided/);
  await answered(
    {
      text: 'ok but why do you need this?',
      reply_to_message: { ...card, from: BOT },
    },
    /^Not decided/
  );

  api.say({ text: 'yes', reply_to_message: { ...card, from: BOT } });
  await waitUntil(async () => {
    const { state } = await services.approvals.get(ref);

    return state === 'approved';
  });
});
