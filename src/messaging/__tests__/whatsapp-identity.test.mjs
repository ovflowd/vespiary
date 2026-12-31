import assert from 'node:assert/strict';
import { once } from 'node:events';
import { describe, it } from 'node:test';
import { deflateSync } from 'node:zlib';

import * as baileys from '@whiskeysockets/baileys';
import { WebSocketServer } from 'ws';

import { inbox } from '#api/routes/notifications.mjs';
import { createLogger } from '#core/logger.mjs';
import { DIGEST_PENDING } from '#services/notifications.mjs';
import { createTestServices } from '#test/services.mjs';
import { waitUntil } from '#test/wait.mjs';
import { TERMS } from '#web/lib/terms.mjs';

import {
  CHANNEL_KV_PREFIX,
  LINK_ATTEMPTS_PER_HOUR,
  OUTBOX_NAMESPACE,
} from '../constants.mjs';
import { createHub } from '../hub.mjs';
import { deliverInbox, deliveryStatus } from '../notification-delivery.mjs';
import { tick } from '../platforms/__tests__/fixtures/fakes.mjs';
import { useKvAuthState } from '../platforms/whatsapp-auth.mjs';
import { createScopedKv } from '../scoped-kv.mjs';
import { GROUP, PHONES } from './fixtures/harness.mjs';

/** @import { createPlatform } from '../platforms/whatsapp.mjs' */
/** @import { ChannelStats } from '../types.d.ts' */
/** @import { ManualClock, TestServices } from '../../__tests__/fixtures/types.d.ts' */
/** @import { Paths, VespiaryEvent } from '../../core/types.d.ts' */
/** @import { Services } from '../../services/types.d.ts' */
/** @import { Store } from '../../store/types.d.ts' */
/** @import { FastifyRequest } from 'fastify' */
/** @import { AddressInfo } from 'node:net' */
/** @import { TestContext } from 'node:test' */
/** @typedef {ReturnType<typeof baileys.makeWASocket>} Socket */

const { getBinaryNodeChild, getBinaryNodeChildren, proto } = baileys;
const DAY = 86_400_000;
const BOT = '15550000000';
const BOT_LID = '11111111111111@lid';
const ALICE_LID = '98765432101234@lid';
const CAROL_LID = '98765432105678@lid';
/** A stranger's. */
const LID = '66600000000001@lid';

/**
 * @param {string} phone
 * @returns {string}
 */
const jid = phone => `${phone}@s.whatsapp.net`;

const IN_GROUP = { from: GROUP, participant: LID, addressing_mode: 'lid' };

/**
 * The stanzas that the library sends before it has signed in, which nothing
 * encrypts yet.
 *
 * @param {Buffer} data
 * @returns {Promise<baileys.BinaryNode[]>}
 */
const stanzasIn = async data => {
  const header = baileys.NOISE_WA_HEADER.length;
  /** @type {baileys.BinaryNode[]} */
  const stanzas = [];
  let at = data.subarray(0, 2).toString() === 'WA' ? header : 0;
  while (at < data.length) {
    const end = at + 3 + data.readUIntBE(at, 3);
    const stanza = await baileys
      .decodeBinaryNode(data.subarray(at + 3, end))
      .catch(() => null);
    if (stanza?.tag === 'iq') {
      stanzas.push(stanza);
    }
    at = end;
  }
  return stanzas;
};

/**
 * A hub over real services whose one WhatsApp channel runs the library's own
 * socket. Alice owns the instance and Carol is a member, both known by phone
 * number. The server tells whose a phone number is, and nothing else; what the
 * channel sends is only noted.
 *
 * @param {TestContext} test
 * @param {{ group?: string, silent?: boolean, members?: string[] }} [options]
 * @returns
 * {Promise<{ whatsapp: { silent: boolean;
 *   accounts: Record<string, string>;
 *   questions: string[][];
 *   };
 *   hub: ReturnType<typeof createHub>;
 *   socket: () => Socket;
 *   sent: { jid: string;
 *   content: any;
 *   }[];
 *   deliver: (text: string, attrs: Record<string, string>, tag?: string) => void;
 *   stats: () => ChannelStats;
 *   receive: (text: string, attrs?: Record<string, string>, tag?: string) => Promise<void>;
 *   reconnect: () => Promise<void>;
 *   alerts: () => Promise<unknown[]>;
 *   chatTexts: () => Promise<string>;
 *   services: Services;
 *   store: Store;
 *   storePath: string | null;
 *   clock: ManualClock;
 *   events: TestServices['events'];
 *   recorded: VespiaryEvent[];
 *   paths: Paths;
 *   nodeId: string;
 *   eventsOf(type: string): VespiaryEvent[];
 *   cleanup(): Promise<void>;
 *   [Symbol.asyncDispose](): PromiseLike<void>;
 *   }>}
 */
const setup = async (
  test,
  { group, silent = false, members = [ALICE_LID, CAROL_LID, LID] } = {}
) => {
  const whatsapp = {
    silent,
    /** @type {Record<string, string>} */
    accounts: { [PHONES.alice]: ALICE_LID, [PHONES.carol]: CAROL_LID },
    /** @type {string[][]} The numbers of every question */
    questions: [],
    /** @type {(() => Promise<void>) | null} */
    beforeAnswer: null,
  };
  /** @type {Socket[]} */
  const sockets = [];
  const socket = () => /** @type {Socket} */ (sockets.at(-1));
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(server, 'listening');
  const { port } = /** @type {AddressInfo} */ (server.address());
  /** @param {Buffer} data */
  const answer = async data => {
    const stanzas = await stanzasIn(data);
    for (const iq of stanzas) {
      const usync = getBinaryNodeChild(iq, 'usync');
      const users = getBinaryNodeChildren(
        getBinaryNodeChild(usync, 'list'),
        'user'
      ).map(({ attrs }) => attrs.jid);
      if (!usync || whatsapp.silent) {
        continue;
      }
      whatsapp.questions.push(users);
      const content = users.map(user => ({
        tag: 'user',
        attrs: { jid: user },
        content: [
          { tag: 'lid', attrs: { val: whatsapp.accounts[user.split('@')[0]] } },
        ].filter(({ attrs }) => attrs.val),
      }));
      socket().ws.emit(`TAG:${iq.attrs.id}`, {
        tag: 'iq',
        attrs: { id: iq.attrs.id, type: 'result' },
        content: [
          {
            tag: 'usync',
            attrs: {},
            content: [{ tag: 'list', attrs: {}, content }],
          },
        ],
      });
    }
  };
  server.on('connection', client => client.on('message', answer));

  const t = await createTestServices();
  const { services } = t;
  await services.people.create({
    name: 'Alice',
    roles: ['owner'],
    identities: { whatsapp: [PHONES.alice] },
  });
  await services.people.create({
    name: 'Carol',
    roles: ['member'],
    identities: { whatsapp: [PHONES.carol] },
  });
  await services.settings.update('messaging', {
    channels: [{ id: 'wa', platform: 'whatsapp', dm: true, group }],
    notifications: { defaults: { errors: 'immediate' } },
  });
  await services.kv.set('integration.terms', 'whatsapp:wa', {
    version: TERMS.whatsapp.version,
  });
  const auth = await useKvAuthState(
    createScopedKv(services.kv, `${CHANNEL_KV_PREFIX}wa`),
    baileys
  );
  auth.state.creds.me = {
    id: `${BOT}:3@s.whatsapp.net`,
    lid: BOT_LID.replace('@', ':3@'),
  };
  await auth.saveCreds();
  /** @type {{ jid: string, content: any }[]} */
  const sent = [];
  const hub = createHub(
    {
      config: /** @type {any} */ ({}),
      services,
      events: t.events,
      log: createLogger({ level: 'silent' }),
      paths: t.paths,
      nodeId: t.nodeId,
      isLeader: () => true,
      leaderEpoch: () => 1,
      verifyLeader: async () => true,
      url: () => null,
      secrets: /** @type {any} */ ({}),
      clock: t.clock,
    },
    {
      libs: {
        whatsapp: {
          ...baileys,
          fetchLatestBaileysVersion: undefined,
          timing: {
            backoffBaseMs: 1,
            numberCheckMs: 10,
            // With an answer on its way, a slow test would ask over and over.
            numberRetryMs: silent ? 10 : 10_000,
            numberAskMs: silent ? 10 : 10_000,
          },
          /**
           * @param {baileys.UserFacingSocketConfig} config
           * @returns {ReturnType<typeof baileys.makeWASocket>}
           */
          makeWASocket: config => {
            const made = baileys.makeWASocket({
              ...config,
              // The local server answers only number lookups. Keep unanswered
              // handshakes and queries from holding the worker open for a minute.
              connectTimeoutMs: 2000,
              defaultQueryTimeoutMs: 2000,
              waWebSocketUrl: `ws://127.0.0.1:${port}`,
            });
            Object.assign(made, {
              groupMetadata: async () => ({
                id: GROUP,
                participants: members.map(id => ({ id })),
              }),
              /**
               * @param {string} to @param {any} content
               * @returns {Promise<{ key: { id: string; remoteJid: string; }; }>}
               */
              sendMessage: async (to, content) => {
                sent.push({ jid: to, content });
                return { key: { id: `OUT${sent.length}`, remoteJid: to } };
              },
            });
            sockets.push(made);
            return made;
          },
        },
      },
    }
  );
  test.after(async () => {
    await hub.stop();
    await t.cleanup();
    for (const client of server.clients) {
      client.terminate();
    }
    server.close();
  });

  const runtime = () => {
    const found = hub.runtime('wa');
    assert.ok(found);
    return found;
  };
  /** Signs the newest socket in, and waits for the answer about People. */
  const connect = async (count = 1) => {
    await waitUntil(() => sockets.length === count && socket().ws.isOpen);
    const before = whatsapp.questions.length;
    socket().ev.emit('connection.update', { connection: 'open' });
    // Without a question a test goes on, to fail by what it checks.
    await waitUntil(
      () => whatsapp.silent || whatsapp.questions.length > before,
      { timeoutMs: 1000 }
    ).catch(() => {});
    await tick();
    await tick();
  };
  await hub.start();
  await connect();

  let delivered = 0;
  let received = 0;
  /**
   * Has WhatsApp deliver a message. Its padding is left out: the library only
   * strips it from encrypted text.
   *
   * @param {string} text
   * @param {Record<string, string>} attrs What is on it
   * @param {string} [tag] The kind of stanza
   */
  const deliver = (text, attrs, tag = 'message') => {
    delivered += 1;
    socket().ws.emit(`CB:${tag}`, {
      tag,
      attrs: { id: `M${delivered}`, type: 'text', t: '1765000000', ...attrs },
      content: [
        {
          tag: 'plaintext',
          attrs: {},
          content: proto.Message.encode({ conversation: text }).finish(),
        },
      ],
    });
  };

  return {
    ...t,
    whatsapp,
    hub,
    socket,
    sent,
    deliver,
    stats: () => runtime().stats,
    /**
     * Has WhatsApp deliver a message, from the stranger unless told otherwise,
     * and waits until it was handled.
     *
     * @param {string} text
     * @param {Record<string, string>} [attrs] What else is on it
     * @param {string} [tag] The kind of stanza
     */
    receive: async (text, attrs = {}, tag = undefined) => {
      received += 1;
      deliver(text, { from: LID, notify: 'Alice', ...attrs }, tag);
      await waitUntil(() => runtime().stats.received === received);
      await runtime().chain;
      await runtime().links;
    },
    /** Drops the connection, so that the channel makes a new socket. */
    reconnect: async () => {
      const count = sockets.length;
      const error = Object.assign(new Error('lost'), {
        output: { statusCode: baileys.DisconnectReason.connectionLost },
      });
      socket().ev.emit('connection.update', {
        connection: 'close',
        lastDisconnect: { error, date: new Date() },
      });
      await connect(count + 1);
    },
    /**
     * The kinds of the alerts so far.
     * @returns {Promise<unknown[]>}
     */
    alerts: async () => {
      const alerts = await services.eventsLog.list({ types: ['alert'] });
      return alerts.map(({ data }) => data.kind);
    },
    /**
     * What went out or waits to go out in chat, of the hub's own accord.
     * @returns {Promise<string>}
     */
    chatTexts: async () => {
      await hub.progress.idle();
      const ids = await services.kv.keys(OUTBOX_NAMESPACE);
      const entries = await Promise.all(
        ids.map(id => services.kv.get(OUTBOX_NAMESPACE, id))
      );
      return entries.map(({ message }) => message.text).join('\n');
    },
  };
};

/**
 * Puts a pair of a LID and a phone number into the list that the library
 * keeps.
 *
 * @param {Socket} socket
 * @param {string} phone
 * @returns {Promise<void>}
 */
const store = (socket, phone) =>
  socket.signalRepository.lidMapping.storeLIDPNMappings([
    { lid: LID, pn: jid(phone) },
  ]);

/**
 * The bot's phone hands over its chat history, with such a pair.
 *
 * @param {Socket} socket
 * @param {string} phone
 * @returns {Promise<void>}
 */
const syncHistory = (socket, phone) => {
  const syncType = proto.HistorySync.HistorySyncType.RECENT;
  const history = proto.HistorySync.encode({
    syncType,
    conversations: [],
    phoneNumberToLidMappings: [{ pnJid: jid(phone), lidJid: LID }],
  }).finish();
  return socket.upsertMessage(
    {
      key: { id: 'H1', remoteJid: jid(BOT), fromMe: true },
      message: {
        protocolMessage: {
          type: proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION,
          historySyncNotification: {
            syncType,
            initialHistBootstrapInlinePayload: deflateSync(history),
          },
        },
      },
    },
    'notify'
  );
};

/**
 * @param {Socket} socket
 * @returns {Promise<string | null>}
 */
const listed = socket => socket.signalRepository.lidMapping.getPNForLID(LID);

describe('who a WhatsApp message is from', () => {
  it('confirms a private link when the directory resolves a device LID to the linked phone', async test => {
    const { services, receive } = await setup(test);
    const { code } = await services.people.createLinkCode('Alice');
    await receive(`/link ${code}`, { from: ALICE_LID.replace('@', ':7@') });
    const alice = await services.people.get('Alice');
    const verified = await services.people.verifiedDm(alice, 'whatsapp', {
      channelId: 'wa',
      id: PHONES.alice,
    });
    assert.equal(verified, ALICE_LID);
  });

  for (const [kind, attrs, chat] of /** @type {const} */ ([
    ['a private message', { from: ALICE_LID }, ALICE_LID],
    ['another device', { from: ALICE_LID.replace('@', ':7@') }, ALICE_LID],
    [
      'a group message',
      { ...IN_GROUP, participant: ALICE_LID },
      jid(PHONES.alice),
    ],
    [
      'a private message by number',
      { from: jid(PHONES.alice) },
      jid(PHONES.alice),
    ],
  ])) {
    it(`is the person whose number WhatsApp has for the account: ${kind}`, async test => {
      const group = 'participant' in attrs ? GROUP : undefined;
      const { receive, sent, stats, alerts, whatsapp } = await setup(test, {
        group,
      });
      assert.deepEqual(whatsapp.questions[0], [
        jid(PHONES.alice),
        jid(PHONES.carol),
      ]);
      await receive('/people', attrs);

      assert.equal(stats().commands, 1);
      assert.match(sent.at(-1)?.content.text, /People/);
      assert.equal(sent.at(-1)?.jid, chat);
      const told = await alerts();
      assert.deepEqual(told, []);
    });
  }

  for (const [source, fill] of /** @type {const} */ ([
    ['the list of numbers that the library keeps', store],
    ["the history of the bot's phone", syncHistory],
  ])) {
    it(`is never taken from ${source}`, async test => {
      const { socket, receive, services, stats } = await setup(test);
      await fill(socket(), PHONES.alice);
      const pair = await listed(socket());
      assert.equal(pair, `${PHONES.alice}:0@s.whatsapp.net`);

      await receive(`/trust ${PHONES.stranger} mallory owner`);
      assert.equal(stats().commands, 0);
      assert.equal(stats().droppedUnknown, 1);
      const people = await services.people.list();
      assert.deepEqual(
        people.map(person => person.name),
        ['Alice', 'Carol']
      );
    });
  }

  it('is never a number or an account that came beside the address', async test => {
    const { socket, whatsapp, deliver, reconnect, stats } = await setup(test, {
      group: GROUP,
    });
    const people = whatsapp.questions[0];
    const senders = [LID, jid(PHONES.stranger)];
    const kinds = [
      ...senders.map(from => ({ tag: 'message', attrs: { from } })),
      ...['message', 'status'].flatMap(tag =>
        senders.map(participant => ({
          tag,
          attrs: { from: GROUP, participant },
        }))
      ),
    ];
    const names = [
      ...['sender', 'participant', 'peer_recipient'].flatMap(who => [
        `${who}_pn`,
        `${who}_lid`,
      ]),
      'participant',
    ];
    /** @type {Record<string, string>[]} */
    const modes = [{}, { addressing_mode: 'lid' }, { addressing_mode: 'pn' }];
    const stanzas = kinds.flatMap(({ tag, attrs }) =>
      names
        .filter(name => !(name in attrs))
        .flatMap(name =>
          [jid(PHONES.alice), ALICE_LID].flatMap(alice =>
            modes.map(mode => ({
              tag,
              attrs: { ...attrs, ...mode, [name]: alice },
              claim: `${name}=${alice} beside ${'participant' in attrs ? attrs.participant : attrs.from}`,
            }))
          )
        )
    );
    let count = 0;
    /** @type {string[]} */
    const taken = [];

    for (const again of [false, true]) {
      if (again) {
        await reconnect();
      }
      /** @type {Map<string, string>} */
      const claims = new Map();
      // What the library itself makes of each stanza.
      socket().ev.on('messages.upsert', ({ messages }) => {
        for (const { key } of messages) {
          const { id, ...ids } = key;
          const claim = claims.get(String(id));
          const isAlice = Object.values(ids).some(value =>
            [PHONES.alice, ALICE_LID.split('@')[0]].includes(
              String(value).split('@')[0]
            )
          );
          if (claim && isAlice) {
            taken.push(claim);
          }
        }
      });
      for (const { tag, attrs, claim } of stanzas) {
        count += 1;
        claims.set(`C${count}`, claim);
        deliver('/people', { ...attrs, id: `C${count}` }, tag);
      }
      await waitUntil(
        () => stats().commands + stats().droppedUnknown === count
      );
    }

    assert.equal(count, 2 * 6 * (2 * 7 + 4 * 6));
    assert.equal(stats().commands, 0);
    assert.equal(stats().droppedUnknown, count);
    // The one that WhatsApp's servers write there still reaches the library,
    // which only finds its encryption sessions with it.
    assert.deepEqual([...new Set(taken)].toSorted(), [
      `participant_lid=${ALICE_LID} beside ${jid(PHONES.stranger)}`,
      `participant_pn=${jid(PHONES.alice)} beside ${LID}`,
      `sender_lid=${ALICE_LID} beside ${jid(PHONES.stranger)}`,
      `sender_pn=${jid(PHONES.alice)} beside ${LID}`,
    ]);
    // No message made the bot ask who somebody in People is. It may ask a few
    // times over each connection when the answer is slow.
    const own = whatsapp.questions.filter(({ length }) => length > 1);
    assert.deepEqual([...new Set(own.map(String))], [String(people)]);
    assert.ok(own.length < 10, `asked ${own.length} times`);
  });

  it('is not learned by the library from what a sending app can write', async test => {
    const { socket, deliver, receive } = await setup(test);
    const claim = { peer_recipient_pn: jid(PHONES.alice) };
    const queued = new Promise(resolve => {
      socket().ev.on('messages.upsert', ({ type }) => {
        if (type === 'append') {
          resolve(type);
        }
      });
    });
    deliver('sent while offline', { from: LID, offline: '1', ...claim });
    await receive('sent now', claim);
    await queued;

    const pair = await listed(socket());
    assert.equal(pair, null);
  });

  it("is not the bot's own number after its phone wrote to the sender", async test => {
    const { socket, deliver, receive, services, stats } = await setup(test);
    // The owner runs the bot on their own number.
    await services.people.link('Alice', 'whatsapp', BOT);
    // WhatsApp puts the writer's number on it, and the library keeps that
    // number for the recipient.
    deliver('hi', { from: BOT_LID, recipient: LID, sender_pn: jid(BOT) });
    await waitUntil(async () => {
      const pair = await listed(socket());
      return pair === `${BOT}:0@s.whatsapp.net`;
    });

    await receive(`/trust ${PHONES.stranger} mallory owner`);
    assert.equal(stats().commands, 0);
    assert.equal(stats().droppedUnknown, 1);
  });

  it('is told to the owners once a day when no number in People has the account', async test => {
    const { receive, alerts, chatTexts, clock } = await setup(test);
    await receive('hello?');
    await receive('hello?', { sender_pn: jid(PHONES.stranger) });
    let told = await alerts();
    assert.deepEqual(told, ['messaging.unnamed_sender']);
    const text = await chatTexts();
    assert.match(text, /create a link code for them under People/);

    clock.advance(DAY + 1);
    await receive('hello?');
    told = await alerts();
    assert.equal(told.length, 2);
  });

  for (const [text, count] of /** @type {const} */ ([
    ['good morning', 0],
    ['yes K7Q2', 1],
    ['/status', 1],
  ])) {
    it(`is told to the owners when it was for the bot: ${text}`, async test => {
      const { receive, alerts } = await setup(test, { group: GROUP });
      await receive(text, IN_GROUP);
      const told = await alerts();
      assert.equal(told.length, count);
    });
  }

  it('does not take long to look at, however long the text is', async test => {
    const { receive, stats } = await setup(test, { group: GROUP });
    const before = process.cpuUsage();
    await receive(`@${','.repeat(65_535)}`, IN_GROUP);
    const { user } = process.cpuUsage(before);
    assert.equal(stats().droppedUnknown, 1);
    assert.ok(user < 4_000_000, `${user} µs`);
  });

  it('is not known before WhatsApp answered, which the owners hear, and known afterwards', async test => {
    const { whatsapp, receive, stats, alerts, chatTexts } = await setup(test, {
      silent: true,
    });
    await receive('/people', { from: ALICE_LID });
    assert.equal(stats().commands, 0);
    const told = await alerts();
    assert.deepEqual(told, ['messaging.unchecked_sender']);
    const text = await chatTexts();
    assert.match(text, /Could not check who sent .* send it again/);

    whatsapp.silent = false;
    await waitUntil(async () => {
      await receive('/people', { from: ALICE_LID });
      return stats().commands > 0;
    });
  });

  it('is somebody new in People without a restart, and nobody removed', async test => {
    const { whatsapp, receive, services, stats } = await setup(test);
    whatsapp.accounts[PHONES.dave] = LID;
    const dave = await services.people.create({
      name: 'Dave',
      roles: ['owner'],
      identities: { whatsapp: [PHONES.dave] },
    });
    await waitUntil(() => whatsapp.questions.at(-1)?.length === 3);
    await tick();
    await receive('/people');
    assert.equal(stats().commands, 1);

    await services.people.unlink(dave.id, 'whatsapp', PHONES.dave);
    await receive('/people');
    assert.equal(stats().commands, 1);
    assert.equal(stats().droppedUnknown, 1);
  });

  it('is the person who linked the account', async test => {
    const { receive, services, stats, alerts } = await setup(test);
    const { code } = await services.people.createLinkCode('Carol');
    // An honest app writes the bot's own number there, as it wrote to it.
    await receive(`/link ${code}`, { peer_recipient_pn: jid(BOT) });

    assert.equal(stats().links, 1);
    const carol = await services.people.get('Carol');
    assert.deepEqual(carol.identities.whatsapp, [PHONES.carol, LID]);
    await services.people.unlink(carol.id, 'whatsapp', PHONES.carol);
    await receive('/status', { sender_pn: jid(PHONES.stranger) });
    assert.equal(stats().commands, 1);
    const told = await alerts();
    assert.deepEqual(told, []);
  });

  for (const [number, account] of /** @type {const} */ ([
    ['Alice', 'Carol'],
    ['Carol', 'Alice'],
  ])) {
    it(`is nobody when the number belongs to ${number} and the account is linked to ${account}`, async test => {
      const { receive, services, stats, alerts, chatTexts } = await setup(test);
      const from = number === 'Alice' ? ALICE_LID : CAROL_LID;
      await services.people.link(account, 'whatsapp', from);
      await receive('/people', { from });
      await receive('/status', { from });

      assert.equal(stats().commands, 0);
      assert.equal(stats().droppedUnknown, 2);
      const told = await alerts();
      assert.deepEqual(told, ['messaging.ambiguous_sender']);
      const text = await chatTexts();
      assert.match(
        text,
        new RegExp(`number belongs to ${number}, its account to ${account}`)
      );
    });
  }
});

for (const evidence of ['phone-addressed', 'LID-addressed alias']) {
  it(`keeps Alice's link code and People unchanged when Carol owns the verified account: ${evidence}`, async t => {
    const { services, receive, sent, whatsapp } = await setup(t);
    const before = await services.people.get('Alice');
    const alice = await services.people.unlink(
      before.id,
      'whatsapp',
      PHONES.alice
    );
    const carol = await services.people.link('Carol', 'whatsapp', LID);
    whatsapp.accounts[PHONES.alice] = LID;
    const { code } = await services.people.createLinkCode(alice.id);

    if (evidence === 'phone-addressed') {
      await receive(`/link ${code}`, { from: jid(PHONES.alice) });
      assert.match(
        sent.at(-1)?.content.text ?? '',
        /already linked to someone else/
      );
    } else {
      await assert.rejects(
        services.people.redeemLinkCode(code, 'whatsapp', {
          id: PHONES.alice,
          channelId: 'wa',
          chatId: LID,
          lid: LID,
        }),
        { code: 'E_CONFLICT' }
      );
    }

    const recipient = await services.people.get(alice.id);
    assert.deepEqual(recipient.identities, alice.identities);
    const accountOwner = await services.people.get(carol.id);
    assert.deepEqual(accountOwner.identities, carol.identities);
    const proofs = await services.kv.keys('private-chat');
    assert.deepEqual(proofs, []);
    whatsapp.accounts[PHONES.alice] = ALICE_LID;
    await receive(`/link ${code}`, { from: jid(PHONES.alice) });
    assert.match(sent.at(-1)?.content.text ?? '', /Linked:.*Alice/);
  });
}

for (const admission of ['allowed', 'group only', 'rate limited']) {
  it(`keeps WhatsApp ingress moving during a private link: ${admission}`, async t => {
    const { services, hub, deliver, stats } = await setup(t, {
      group: GROUP,
    });
    const runtime = hub.runtime('wa');
    assert.ok(runtime);
    const { code } = await services.people.createLinkCode('Carol');
    if (admission === 'group only') {
      await services.people.update('Carol', {
        permissions: { chats: ['group'] },
      });
    } else if (admission === 'rate limited') {
      for (let i = 0; i < LINK_ATTEMPTS_PER_HOUR; i += 1) {
        assert.ok(
          hub.limiter.take(`link:wa:${PHONES.carol}`, LINK_ATTEMPTS_PER_HOUR)
        );
      }
    }
    const directory = Promise.withResolvers();
    const started = Promise.withResolvers();
    const adapter = /** @type {ReturnType<typeof createPlatform>} */ (
      runtime.platform
    );
    assert.ok(adapter);
    const verify = t.mock.method(adapter, 'resolveDmAccount', async () => {
      started.resolve(undefined);
      await directory.promise;
      return CAROL_LID;
    });
    try {
      deliver(`/link ${code}`, { from: jid(PHONES.carol), notify: 'Carol' });
      if (admission === 'allowed') {
        await started.promise;
      }
      deliver('/help', {
        from: GROUP,
        participant: ALICE_LID,
        addressing_mode: 'lid',
      });
      await waitUntil(() => stats().commands === 1, {
        what: 'the group help command',
        timeoutMs: 2000,
      });
      assert.equal(verify.mock.callCount(), admission === 'allowed' ? 1 : 0);
      assert.equal(stats().links, 0);
    } finally {
      directory.resolve(undefined);
    }
    await runtime.links;
    assert.equal(stats().links, admission === 'allowed' ? 1 : 0);
  });
}

for (const action of ['list', 'readAll', 'delivery', 'web test']) {
  it(`serves the inbox during WhatsApp readiness: ${action}`, async t => {
    const { services, hub, clock, receive, socket } = await setup(t, {
      group: GROUP,
    });
    const { code, personId } = await services.people.createLinkCode('Alice');
    await receive(`/link ${code}`, { from: ALICE_LID });
    if (action === 'web test') {
      await services.settings.update('messaging', { web: { enabled: true } });
    }
    const metadata = await socket().groupMetadata(GROUP);
    socket().ev.emit('groups.update', [{ id: GROUP }]);
    const membership = Promise.withResolvers();
    const unexpected = Promise.withResolvers();
    const started = Promise.withResolvers();
    const held = t.mock.method(socket(), 'groupMetadata', async () => {
      started.resolve(undefined);
      if (held.mock.callCount() > 0) {
        unexpected.resolve(undefined);
      }
      await membership.promise;
      return metadata;
    });
    const ctx = { services, clock, messagingHub: () => hub };
    const request = /** @type {FastifyRequest} */ (
      /** @type {unknown} */ ({
        auth: { role: 'admin', via: 'web', actor: 'Alice', personId },
        method: 'GET',
        query: { limit: '1' },
      })
    );
    const readiness = inbox(ctx, {
      ...request,
      query: { limit: '1', readiness: '1' },
    });
    try {
      await Promise.race([started.promise, readiness]);
      assert.equal(held.mock.callCount(), 1);
      /** Fail as soon as the ordinary request consults the live adapter. */
      const unexpectedCheck = async () => {
        await unexpected.promise;
        assert.fail('Inbox performed another live membership check');
      };
      /** @type {FastifyRequest['body']} */
      let body = { action };
      if (action === 'delivery') {
        body = { action, kinds: ['approval'] };
      } else if (action === 'web test') {
        body = { action: 'test', channel: 'web' };
      }
      const page = await Promise.race([
        action === 'list'
          ? inbox(ctx, request)
          : inbox(ctx, {
              ...request,
              method: 'POST',
              body,
            }),
        unexpectedCheck(),
      ]);
      assert.equal(typeof page.unread, 'number');
      assert.deepEqual(
        page.connected,
        action === 'web test' ? ['web'] : undefined
      );
      if (action === 'web test') {
        await hub.drainOutbox();
        const messages = await services.webChat.list(personId);
        assert.match(messages[0]?.text ?? '', /Test notification/);
      }
      if (action === 'delivery') {
        assert.deepEqual(page.delivery?.kinds, ['approval']);
      }
    } finally {
      membership.resolve(undefined);
      const status = await readiness;
      assert.ok(status.connected?.includes('whatsapp'));
    }
  });
}

const reassignedEvidence = new Set([
  'reassigned phone',
  'former account linked to Carol',
  'current account linked to Carol',
  'legacy conflicting explicit LID after confirmation',
]);
const oldAccountOwned = [
  'cached phone and LID belong to different people',
  'former account linked to Carol',
  'authenticated LID linked to Carol',
  'missing current answer with conflicting cache',
];
const conflictingEvidence = new Set([
  'current account linked to Carol',
  ...oldAccountOwned.filter(
    evidence => evidence !== 'former account linked to Carol'
  ),
]);

/**
 * Redeem a link while the cached and current answers may differ.
 * @param {TestContext} t - Test using the local WhatsApp server
 * @param {string} from - Private chat address
 * @param {string} evidence - Initial account evidence for the case
 * @returns {Promise<Awaited<ReturnType<typeof setup>> & {personId:string}>} Linked test fixture
 */
const redeemPrivateLink = async (t, from, evidence) => {
  const fixture = await setup(t, {
    group: GROUP,
    ...((from === jid(PHONES.stranger) ||
      evidence === 'missing current answer') && { members: [from] }),
  });
  const { services, receive, whatsapp } = fixture;
  const { code, personId } = await services.people.createLinkCode(
    from === jid(PHONES.stranger) ? 'Carol' : 'Alice'
  );
  if (reassignedEvidence.has(evidence)) {
    whatsapp.accounts[PHONES.alice] = LID;
  } else if (evidence.startsWith('missing current answer')) {
    delete whatsapp.accounts[PHONES.alice];
  }
  if (evidence === 'current account linked to Carol') {
    await services.people.link('Carol', 'whatsapp', LID);
  } else if (oldAccountOwned.includes(evidence)) {
    await services.people.link('Carol', 'whatsapp', ALICE_LID);
  }
  if (evidence === 'legacy cached proof') {
    await services.kv.set(
      'private-chat',
      `${personId}:whatsapp:${PHONES.alice}`,
      {
        kind: 'dm',
        channelId: 'wa',
        chatId: from,
        lid: ALICE_LID,
      }
    );
  } else {
    await receive(`/link ${code}`, {
      from,
      ...(from === jid(PHONES.stranger) && { sender_lid: ALICE_LID }),
    });
  }
  return { ...fixture, personId };
};

for (const [path, from, evidence] of /** @type {const} */ ([
  ['test', ALICE_LID.replace('@', ':7@'), 'LID-addressed'],
  ['digest', ALICE_LID.replace('@', ':7@'), 'LID-addressed'],
  ['test', jid(PHONES.alice), 'same account'],
  ['digest', jid(PHONES.alice), 'same account'],
  ['test', jid(PHONES.alice), 'reassigned phone'],
  ['digest', jid(PHONES.alice), 'reassigned phone'],
  ['test', jid(PHONES.alice), 'former account linked to Carol'],
  ['digest', jid(PHONES.alice), 'former account linked to Carol'],
  ['help', jid(PHONES.alice), 'former account linked to Carol'],
  ['unconfirmed', ALICE_LID, 'authenticated LID linked to Carol'],
  [
    'unconfirmed',
    jid(PHONES.alice),
    'missing current answer with conflicting cache',
  ],
  ['unconfirmed', jid(PHONES.alice), 'missing current answer'],
  ['unconfirmed', jid(PHONES.alice), 'current account linked to Carol'],
  [
    'unconfirmed',
    jid(PHONES.alice),
    'legacy conflicting explicit LID after confirmation',
  ],
  [
    'unconfirmed',
    jid(PHONES.alice),
    'cached phone and LID belong to different people',
  ],
  ['unconfirmed', jid(PHONES.alice), 'legacy cached proof'],
  ['unconfirmed', jid(PHONES.stranger), 'unanswered alternate address'],
])) {
  const finalAccount = reassignedEvidence.has(evidence) ? LID : ALICE_LID;
  it(`uses current WhatsApp account evidence for private linking: ${path} from ${from}, ${evidence}`, async t => {
    const {
      services,
      store: peopleStore,
      whatsapp,
      reconnect,
      sent,
      clock,
      hub,
      alerts,
      receive,
      stats,
      eventsOf,
      personId,
    } = await redeemPrivateLink(t, from, evidence);
    if (evidence === 'legacy conflicting explicit LID after confirmation') {
      await deliveryStatus(
        services,
        personId,
        { channel: 'whatsapp', now: clock.now() },
        hub
      );
      // A prior version could write the conflicting identity.
      await peopleStore.run('UPDATE people SET identities = ? WHERE name = ?', [
        JSON.stringify({ whatsapp: [PHONES.carol, LID] }),
        'Carol',
      ]);
      sent.length = 0;
      await hub.drainOutbox();
      assert.deepEqual(sent, []);
      await receive('/help', { from });
      assert.equal(stats().droppedUnknown, 1);
      assert.deepEqual(sent, []);
    }
    const status = await deliveryStatus(services, personId, undefined, hub);
    if (path === 'unconfirmed') {
      if (conflictingEvidence.has(evidence)) {
        const reported = await alerts();
        assert.deepEqual(reported, ['messaging.ambiguous_sender']);
        assert.deepEqual(sent, []);
      } else if (
        evidence !== 'legacy cached proof' &&
        evidence !== 'legacy conflicting explicit LID after confirmation'
      ) {
        assert.match(
          sent.at(-1)?.content.text ?? '',
          /Personal delivery still needs confirmation.*send a new link code to this bot in private/
        );
      }
      assert.deepEqual(status.unconfirmedChats, ['whatsapp']);
      await assert.rejects(
        deliveryStatus(
          services,
          personId,
          { channel: 'whatsapp', now: clock.now() },
          hub
        ),
        /Connect this channel/
      );
    } else {
      assert.ok(status.connected.includes('whatsapp'));
      if (finalAccount === LID) {
        const proof = await services.kv.get(
          'private-chat',
          `${personId}:whatsapp:${PHONES.alice}`
        );
        assert.equal(proof?.lid, LID);
        assert.equal(proof?.phoneLid, LID);
      }
    }
    if (path === 'help') {
      sent.length = 0;
      await receive('/help', { from });
      assert.equal(stats().droppedUnknown, 0);
      assert.equal(stats().commands, 1);
      assert.deepEqual(
        sent.map(message => message.jid),
        [from]
      );
      await receive('/help', { from: finalAccount });
      assert.equal(stats().commands, 2);
      await receive('/help', { from: ALICE_LID });
      assert.equal(stats().commands, 3);
      assert.deepEqual(
        sent.map(message => message.jid),
        [from, finalAccount, ALICE_LID]
      );
      const carol = await services.people.get('Carol');
      assert.deepEqual(
        eventsOf('messaging.inbound')
          .filter(({ data }) => data.handledAs === 'command')
          .map(({ data }) => data.personId),
        [personId, personId, carol.id]
      );
      return;
    }
    whatsapp.accounts[PHONES.alice] = LID;
    await reconnect();
    sent.length = 0;
    if (path === 'test') {
      await deliveryStatus(
        services,
        personId,
        { channel: 'whatsapp', now: clock.now() },
        hub
      );
      await hub.drainOutbox();
    } else {
      await services.kv.set('notification-delivery', `person:${personId}`, {
        action: 'delivery',
        channels: ['whatsapp'],
        kinds: ['alert'],
        start: 0,
        end: 0,
      });
      await services.eventsLog.append('alert', {
        data: {
          kind: 'hooks.failed',
          level: 'error',
          text: 'Hook could not run',
        },
      });
      await deliverInbox({
        services,
        clock,
        hub,
        log: createLogger({ level: 'silent' }),
      });
    }
    assert.deepEqual(
      sent.map(message => message.jid),
      path === 'unconfirmed' ? [] : [finalAccount]
    );
  });
}

for (const [path, event, roster] of /** @type {const} */ ([
  ['test', 'no event', 'removed'],
  ['digest', 'no event', 'removed'],
  ['command reply', 'no event', 'removed'],
  ['deferred reply', 'no event', 'removed'],
  ['readiness', 'group-participants.update', 'removed'],
  ['readiness', 'groups.update', 'removed'],
  ['readiness', 'groups.upsert', 'removed'],
  ['test', 'no event', 'reassigned phone-only row'],
  ['digest', 'group-participants.update', 'reassigned phone-only row'],
  ['command reply', 'no event', 'reassigned phone-only row'],
  ['deferred reply', 'no event', 'reassigned phone-only row'],
  ['readiness', 'group-participants.update', 'reassigned phone-only row'],
  ['test', 'group-participants.update', 'matching phone-only row'],
  ['digest', 'group-participants.update', 'unresolved phone-only row'],
])) {
  it(`requires current WhatsApp group membership: ${path}, ${event}, ${roster}`, async t => {
    const members = [ALICE_LID, CAROL_LID];
    const { services, receive, socket, sent, clock, hub, whatsapp } =
      await setup(t, {
        group: GROUP,
        members,
      });
    const { code, personId } = await services.people.createLinkCode('Alice');
    await receive(`/link ${code}`, { from: ALICE_LID });
    const before = await deliveryStatus(services, personId, undefined, hub);
    assert.ok(before.connected.includes('whatsapp'));
    if (path === 'deferred reply') {
      await receive('Please send the update', { from: ALICE_LID });
      // Finish the request acknowledgment before counting deferred replies.
      const runtime = hub.runtime('wa');
      assert.ok(runtime);
      await runtime.forwards;
      assert.ok(sent.some(({ content }) => Boolean(content.react)));
    }
    sent.length = 0;

    if (path === 'test') {
      await deliveryStatus(
        services,
        personId,
        { channel: 'whatsapp', now: clock.now() },
        hub
      );
    }
    members.shift();
    if (roster !== 'removed') {
      members.unshift(jid(PHONES.alice));
      if (roster === 'reassigned phone-only row') {
        whatsapp.accounts[PHONES.alice] = LID;
      } else if (roster === 'unresolved phone-only row') {
        delete whatsapp.accounts[PHONES.alice];
      }
    }
    if (event === 'group-participants.update') {
      socket().ev.emit(event, {
        id: GROUP,
        author: BOT_LID,
        participants: [{ id: ALICE_LID }],
        action: 'remove',
      });
    } else if (event === 'groups.update') {
      socket().ev.emit(event, [{ id: GROUP }]);
    } else if (event === 'groups.upsert') {
      const metadata = await socket().groupMetadata(GROUP);
      socket().ev.emit(event, [metadata]);
    }

    if (path === 'test') {
      await hub.drainOutbox();
    } else if (path === 'command reply') {
      await receive('/people', { from: ALICE_LID });
    } else if (path === 'deferred reply') {
      const [request] = await services.requests.listOpen();
      assert.equal(request?.personId, personId);
      await services.requests.reply(request.id, 'Private update', {
        by: 'orchestrator',
      });
      await hub.sweepReplies();
      const undelivered = await services.requests.undeliveredReplies();
      assert.deepEqual(undelivered, []);
    } else if (path === 'digest') {
      await services.kv.set('notification-delivery', `person:${personId}`, {
        action: 'delivery',
        channels: ['whatsapp'],
        kinds: ['alert'],
        start: 0,
        end: 0,
      });
      await services.eventsLog.append('alert', {
        data: {
          kind: 'hooks.failed',
          level: 'error',
          text: 'Hook could not run',
        },
      });
      await deliverInbox({
        services,
        clock,
        hub,
        log: createLogger({ level: 'silent' }),
      });
    } else {
      const after = await deliveryStatus(services, personId, undefined, hub);
      assert.deepEqual(after.ineligible, ['whatsapp']);
    }
    assert.deepEqual(
      sent.map(message => message.jid),
      roster === 'matching phone-only row' ? [ALICE_LID] : []
    );
  });
}

for (const reason of ['outside the group', 'excluded bot']) {
  it(`reports a confirmed WhatsApp account as ineligible: ${reason}`, async t => {
    const { services, receive, clock, hub, sent } = await setup(t, {
      group: GROUP,
      members: reason === 'outside the group' ? [ALICE_LID] : [CAROL_LID],
    });
    const { code, personId } = await services.people.createLinkCode('Carol');
    await receive(`/link ${code}`, { from: CAROL_LID });
    if (reason === 'excluded bot') {
      await services.people.update(personId, {
        permissions: { actions: ['ask'], channels: ['web'] },
      });
    }
    sent.length = 0;
    const status = await deliveryStatus(services, personId, undefined, hub);
    assert.deepEqual(status.ineligible, ['whatsapp']);
    assert.deepEqual(status.unconfirmedChats, []);
    assert.ok(!status.connected.includes('whatsapp'));
    await assert.rejects(
      deliveryStatus(
        services,
        personId,
        { channel: 'whatsapp', now: clock.now() },
        hub
      ),
      /Check your chat access/
    );
    await hub.drainOutbox();
    assert.deepEqual(sent, []);
  });
}

for (const claim of [
  'phone confirmation',
  'profile creation',
  'profile update',
  'identity link',
]) {
  it(`requires releasing a verified WhatsApp account before reassignment: ${claim}`, async t => {
    const { services, receive, whatsapp, hub, sent, clock } = await setup(t, {
      group: GROUP,
    });
    const aliceLink = await services.people.createLinkCode('Alice');
    await receive(`/link ${aliceLink.code}`, { from: jid(PHONES.alice) });
    whatsapp.accounts[PHONES.carol] = ALICE_LID;
    const carol = await services.people.get('Carol');
    const carolLink = await services.people.createLinkCode(carol.id);
    const sender = {
      id: PHONES.carol,
      channelId: 'wa',
      chatId: jid(PHONES.carol),
      phoneLid: ALICE_LID,
    };
    const identities = { whatsapp: [ALICE_LID] };
    const acquire = () => {
      switch (claim) {
        case 'phone confirmation':
          return services.people.redeemLinkCode(
            carolLink.code,
            'whatsapp',
            sender
          );
        case 'profile creation':
          return services.people.create({ name: 'Bob', identities });
        case 'profile update':
          return services.people.update(carol.id, { identities });
        default:
          return services.people.link(carol.id, 'whatsapp', ALICE_LID);
      }
    };
    await assert.rejects(acquire(), /is linked to someone else/);
    const verified = await deliveryStatus(
      services,
      aliceLink.personId,
      undefined,
      hub
    );
    assert.ok(verified.connected.includes('whatsapp'));

    const test = {
      channel: /** @type {const} */ ('whatsapp'),
      now: clock.now(),
    };
    await deliveryStatus(services, aliceLink.personId, test, hub);
    await services.people.unlink(aliceLink.personId, 'whatsapp', PHONES.alice);
    if (claim === 'phone confirmation') {
      const linked = await acquire();
      assert.equal(linked?.id, carol.id);
      await deliveryStatus(services, carol.id, test, hub);
    } else {
      const linked = await acquire();
      assert.ok(linked?.identities.whatsapp?.includes(ALICE_LID));
    }
    sent.length = 0;
    await hub.drainOutbox();
    assert.deepEqual(
      sent.map(message => message.jid),
      claim === 'phone confirmation' ? [ALICE_LID] : []
    );
  });
}

for (const [site, evidence, expected] of /** @type {const} */ ([
  ['queued LID reply', 'matching and omitted', true],
  ['queued LID reply', 'matching and ambiguous', true],
  ['queued LID reply', 'nonmatching and omitted', null],
  ['phone membership', 'omitted', null],
  ['phone membership', 'nonmatching', false],
  ['phone membership', 'matching', true],
  ['private link lookup', 'matching', ALICE_LID],
  ['private link lookup', 'omitted', undefined],
  ['private link lookup', 'ambiguous', undefined],
])) {
  it(`uses verified WhatsApp account evidence: ${site}, ${evidence}`, async t => {
    const members = [ALICE_LID];
    const { services, receive, hub, socket, sent } = await setup(t, {
      group: GROUP,
      members,
    });
    const runtime = hub.runtime('wa');
    assert.ok(runtime?.platform);
    const adapter = runtime.platform;
    if (site === 'queued LID reply') {
      await receive('Please send the update', { from: ALICE_LID });
      await runtime.forwards;
      const [request] = await services.requests.listOpen();
      assert.ok(request);
      await services.requests.reply(request.id, 'Private update', {
        by: 'orchestrator',
      });
      members.splice(0, 1, jid(PHONES.alice), jid(PHONES.carol));
    }
    const ids = {
      'matching and omitted': [ALICE_LID],
      'matching and ambiguous': [ALICE_LID],
      'nonmatching and omitted': [CAROL_LID],
      matching: [ALICE_LID],
      nonmatching: [CAROL_LID],
      omitted: [],
      ambiguous: [ALICE_LID, CAROL_LID],
    }[evidence];
    const list = ids.map(lid => ({ id: jid(PHONES.alice), lid }));
    if (evidence === 'matching and ambiguous') {
      list.push(
        { id: jid(PHONES.carol), lid: CAROL_LID },
        { id: jid(PHONES.carol), lid: LID }
      );
    }
    const lookup = t.mock.method(socket(), 'executeUSyncQuery', async () => ({
      list,
    }));

    if (site === 'private link lookup') {
      assert.ok(adapter.resolveDmAccount);
      const current = await adapter.resolveDmAccount(jid(PHONES.alice));
      assert.equal(current, expected);
    } else if (site === 'phone membership') {
      assert.ok(adapter.canDm);
      const member = adapter.canDm(PHONES.alice);
      if (expected === null) {
        await assert.rejects(member, { code: 'E_UNAVAILABLE' });
      } else {
        const actual = await member;
        assert.equal(actual, expected);
      }
    } else {
      sent.length = 0;
      await hub.sweepReplies();
      assert.deepEqual(
        sent.map(message => message.jid),
        expected ? [ALICE_LID] : []
      );
      const remaining = await services.requests.undeliveredReplies();
      assert.equal(remaining.length, expected ? 0 : 1);
      if (!expected) {
        lookup.mock.restore();
        await hub.sweepReplies();
        assert.equal(sent.at(-1)?.jid, ALICE_LID);
      }
    }
  });
}

for (const failure of [
  'phone-to-LID directory',
  'group roster',
  'missing phone-to-LID mapping',
  'ambiguous phone-to-LID mapping',
]) {
  it(`retries a queued WhatsApp reply after failure of the ${failure}`, async t => {
    const members = [ALICE_LID];
    const { services, receive, hub, socket, sent } = await setup(t, {
      group: GROUP,
      members,
    });
    await receive('Please send the update', { from: ALICE_LID });
    const runtime = hub.runtime('wa');
    assert.ok(runtime);
    await runtime.forwards;
    const [request] = await services.requests.listOpen();
    assert.ok(request);
    await services.requests.reply(request.id, 'Private update', {
      by: 'orchestrator',
    });
    sent.length = 0;
    members[0] = jid(PHONES.alice);
    const failed = t.mock.method(
      socket(),
      failure === 'group roster' ? 'groupMetadata' : 'executeUSyncQuery',
      async () => {
        if (failure === 'missing phone-to-LID mapping') {
          return { list: [] };
        }
        if (failure === 'ambiguous phone-to-LID mapping') {
          return {
            list: [
              { id: jid(PHONES.alice), lid: ALICE_LID },
              { id: jid(PHONES.alice), lid: CAROL_LID },
            ],
          };
        }
        throw new Error('Temporary WhatsApp outage');
      }
    );
    await hub.sweepReplies();
    assert.equal(sent.length, 0);
    const waiting = await services.requests.undeliveredReplies();
    assert.equal(waiting.length, 1);

    failed.mock.restore();
    await hub.sweepReplies();
    assert.deepEqual(
      sent.map(message => message.jid),
      [ALICE_LID]
    );
    assert.match(sent[0].content.text, /Private update/);
    const remaining = await services.requests.undeliveredReplies();
    assert.deepEqual(remaining, []);
  });
}

for (const failure of ['group roster unavailable', 'bot disconnected']) {
  it(`retains a daily WhatsApp alert during a transport outage: ${failure}`, async t => {
    const { services, clock, hub, socket, receive, sent } = await setup(t, {
      group: GROUP,
    });
    const { code, personId } = await services.people.createLinkCode('Alice');
    await receive(`/link ${code}`, { from: ALICE_LID });
    const runtime = hub.runtime('wa');
    const adapter = runtime?.platform;
    assert.ok(runtime && adapter);
    const owner = `person:${personId}`;
    await services.kv.set('notification-delivery', owner, {
      action: 'delivery',
      channels: ['whatsapp'],
      kinds: [],
      start: 0,
      end: 0,
      byChannel: { whatsapp: { kinds: ['alert'], intervalMinutes: 1440 } },
    });
    const failed = t.mock.method(socket(), 'groupMetadata', async () => {
      throw new Error('Temporary WhatsApp outage');
    });
    socket().ev.emit('groups.update', [{ id: GROUP }]);
    await services.eventsLog.append('alert', {
      data: {
        kind: 'hooks.failed',
        level: 'error',
        text: 'Hook failed during the outage',
      },
    });
    const deps = {
      services,
      clock,
      hub,
      log: createLogger({ level: 'silent' }),
    };
    sent.length = 0;
    try {
      if (failure === 'bot disconnected') {
        runtime.platform = null;
      }
      await deliverInbox(deps);
      const pending = await services.kv.get(
        DIGEST_PENDING,
        `${owner}:whatsapp`
      );
      assert.deepEqual(Object.values(pending ?? {}), [clock.now()]);
      assert.equal(sent.length, 0);
    } finally {
      runtime.platform = adapter;
      failed.mock.restore();
    }

    clock.advance(DAY + 1);
    await deliverInbox(deps);
    assert.deepEqual(
      sent.map(message => message.jid),
      [ALICE_LID]
    );
    assert.match(sent[0].content.text, /Hook failed during the outage/);
  });
}
