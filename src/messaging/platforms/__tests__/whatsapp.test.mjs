import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';

import * as baileys from '@whiskeysockets/baileys';
import { MessageRetryManager } from '@whiskeysockets/baileys/lib/Utils/message-retry-manager.js';

import { waitUntil } from '#test/wait.mjs';

import { useKvAuthState } from '../whatsapp-auth.mjs';
import { createPlatform } from '../whatsapp.mjs';
import {
  EventEmitter,
  memoryKv,
  platformOptions,
  record,
  silentLog,
  tick,
} from './fixtures/fakes.mjs';

/** @import { AddressInfo } from 'node:net' */
/** @import { TestContext } from 'node:test' */

const GROUP = '120363000000000001@g.us';
const BOT = '15550000000';
const ALICE = '15555550100';
const ALICE_LID = '98765432101234@lid';

/** Fast timings so reconnects and pairing waits finish within a test. */
const TIMING = {
  socketLifeMs: 150_000,
  codeMinLeftMs: 45_000,
  pairWindowMs: 60_000,
  pairWaitMs: 300,
  pollMs: 5,
  restartDelayMs: 5,
  unlinkedRetryMs: 5,
  backoffBaseMs: 5,
  backoffMaxMs: 20,
  versionTimeoutMs: 50,
  memberCacheMs: 60_000,
};

/**
 * @param {number} statusCode
 * @returns {{ connection: string; lastDisconnect: { error: Error & { output: { statusCode: number; }; }; }; }}
 */
const closed = statusCode => ({
  connection: 'close',
  lastDisconnect: {
    error: Object.assign(new Error('closed'), { output: { statusCode } }),
  },
});

/**
 * A Baileys surface whose sockets are scripted by the test; auth helpers are
 * the real ones.
 * @param {{ participants?: any[], lids?: Record<string, string>, accounts?: Record<string, string> }} [options]
 * `lids`: Baileys' LID → phone JID store; `accounts`: phone → LID, as WhatsApp's
 * servers answer
 * @returns
 * {{ sockets: any[];
 *   asked: string[][];
 *   lib: Omit<typeof baileys, 'makeWASocket' | 'fetchLatestBaileysVersion' | 'makeCacheableSignalKeyStore' | 'downloadMediaMessage'> & { makeWASocket: typeof makeWASocket;
 *   fetchLatestBaileysVersion: undefined;
 *   makeCacheableSignalKeyStore: undefined;
 *   downloadMediaMessage: () => Promise<Readable>;
 *   timing: typeof TIMING } }}
 */
function fakeBaileys(options = {}) {
  /** @type {any[]} */
  const sockets = [];
  /** @type {string[][]} The numbers of each question */
  const asked = [];
  /**
   * @param {any} config
   * @returns
   * {{ config: any;
   *   ev: EventEmitter;
   *   ws: EventEmitter;
   *   user: any;
   *   ended: boolean;
   *   sent: any[];
   *   codes: string[];
   *   end: () => Promise<void>;
   *   logout: () => Promise<void>;
   *   loggedOut: boolean;
   *   sendMessage: (jid: string, content: any, opts: any) => Promise<{ key: { id: string;
   *   remoteJid: string;
   *   fromMe: boolean;
   *   };
   *   }>;
   *   executeUSyncQuery: ({ users }: baileys.USyncQuery) => Promise<{ list: { id: string | undefined;
   *   lid: string | undefined;
   *   }[];
   *   sideList: never[];
   *   }>;
   *   groupMetadata: () => Promise<{ id: string;
   *   participants: any[];
   *   }>;
   *   groupFetchAllParticipating: () => Promise<{ "120363000000000001@g.us": { id: string;
   *   subject: string;
   *   participants: {}[];
   *   };
   *   '120363000000000009@g.us': { id: string;
   *   subject: string;
   *   participants: never[];
   *   };
   *   }>;
   *   requestPairingCode: (phone: string) => Promise<string>;
   *   signalRepository: { lidMapping: { getPNsForLIDs: (lids: string[]) => Promise<{ lid: string;
   *   pn: string;
   *   }[] | null>;
   *   };
   *   };
   *   updateMediaMessage: () => Promise<{}>;
   *   link(): void;
   *   open(): void;
   *   }}
   */
  const makeWASocket = config => {
    const ev = new EventEmitter();
    const sock = {
      config,
      ev,
      ws: new EventEmitter(),
      user: /** @type {any} */ (undefined),
      ended: false,
      sent: /** @type {any[]} */ ([]),
      codes: /** @type {string[]} */ ([]),
      end: async () => {
        sock.ended = true;
        ev.emit('connection.update', closed(428));
      },
      logout: async () => {
        sock.loggedOut = true;
      },
      loggedOut: false,
      /**
       * @param {string} jid @param {any} content @param {any} opts
       * @returns {Promise<{ key: { id: string; remoteJid: string; fromMe: boolean; }; }>}
       */
      sendMessage: async (jid, content, opts) => {
        sock.sent.push({ jid, content, opts });
        return {
          key: { id: `OUT${sock.sent.length}`, remoteJid: jid, fromMe: true },
        };
      },
      /**
       * @param {baileys.USyncQuery} query
       * @returns {Promise<{ list: { id: string | undefined; lid: string | undefined; }[]; sideList: never[]; }>}
       */
      executeUSyncQuery: async ({ users }) => {
        asked.push(users.map(({ id }) => String(id).split('@')[0]));
        return {
          list: users.map(({ id }) => ({
            id,
            lid: options.accounts?.[String(id).split('@')[0]],
          })),
          sideList: [],
        };
      },
      groupMetadata: async () => ({
        id: GROUP,
        participants: options.participants ?? [],
      }),
      groupFetchAllParticipating: async () => ({
        [GROUP]: { id: GROUP, subject: 'Team', participants: [{}, {}] },
        '120363000000000009@g.us': {
          id: '120363000000000009@g.us',
          subject: 'Another',
          participants: [],
        },
      }),
      /**
       * Like Baileys: the code and a provisional `me` go into the creds before
       * anything is linked.
       */
      /**
       * @param {string} phone
       * @returns {Promise<string>}
       */
      requestPairingCode: async phone => {
        sock.codes.push(phone);
        config.auth.creds.pairingCode = 'ABCD1234';
        config.auth.creds.me = { id: `${phone}@s.whatsapp.net`, name: '~' };
        ev.emit('creds.update', {});
        return 'ABCD1234';
      },
      signalRepository: {
        lidMapping: {
          /**
           * @param {string[]} lids
           * @returns {Promise<{ lid: string; pn: string; }[] | null>}
           */
          getPNsForLIDs: async lids => {
            const pairs = lids.flatMap(lid =>
              options.lids?.[lid] ? [{ lid, pn: options.lids[lid] }] : []
            );
            return pairs.length ? pairs : null;
          },
        },
      },
      updateMediaMessage: async () => ({}),
      /**
       * Completes a QR link: WhatsApp fills `me`, Baileys saves creds and
       * opens.
       */
      link() {
        config.auth.creds.me = {
          id: `${BOT}:3@s.whatsapp.net`,
          lid: '11111111111111:3@lid',
        };
        sock.user = config.auth.creds.me;
        ev.emit('creds.update', {});
        ev.emit('connection.update', { connection: 'open' });
      },
      open() {
        sock.user = {
          id: `${BOT}:3@s.whatsapp.net`,
          lid: '11111111111111:3@lid',
        };
        ev.emit('connection.update', { connection: 'open' });
      },
    };
    sockets.push(sock);
    return sock;
  };
  return {
    sockets,
    asked,
    lib: {
      ...baileys,
      makeWASocket,
      fetchLatestBaileysVersion: undefined,
      makeCacheableSignalKeyStore: undefined,
      downloadMediaMessage: async () =>
        Readable.from([Buffer.from('voice-bytes')]),
      timing: TIMING,
    },
  };
}

/**
 * @param {{ linked?: boolean, group?: string | null, participants?: any[], lids?: Record<string, string>,
 *   accounts?: Record<string, string>, timing?: Partial<typeof TIMING> }} [options]
 * `accounts`: the phone numbers in People with the LIDs WhatsApp has for them
 * @returns
 * {Promise<{ fake: ReturnType<typeof fakeBaileys>;
 *   kv: ReturnType<typeof memoryKv>;
 *   platform: ReturnType<typeof createPlatform>;
 *   seen: ReturnType<typeof record>;
 *   sock: () => ReturnType<typeof fakeBaileys>['sockets'][number];
 *   online: () => Promise<void> }>}
 */
async function setup(options = {}) {
  const fake = fakeBaileys({
    participants: options.participants,
    lids: options.lids,
    accounts: options.accounts,
  });
  fake.lib.timing = { ...TIMING, ...options.timing };
  const kv = memoryKv();
  if (options.linked) {
    const auth = await useKvAuthState(kv, baileys);
    auth.state.creds.me = { id: `${BOT}:3@s.whatsapp.net` };
    await auth.saveCreds();
  }
  const platform = createPlatform(
    platformOptions(
      {
        platform: 'whatsapp',
        group: options.group === undefined ? GROUP : options.group,
      },
      {
        kv,
        lib: fake.lib,
        identities: async () => Object.keys(options.accounts ?? {}),
      }
    )
  );
  const seen = record(platform);
  const sock = () => fake.sockets.at(-1);
  /** Connects, and waits until WhatsApp answered for the numbers in People. */
  const online = async () => {
    sock().open();
    await waitUntil(() => platform.status().status === 'connected');
    // Without a question a test goes on, to fail by what it checks.
    await waitUntil(() => !options.accounts || fake.asked.length > 0, {
      timeoutMs: 1000,
    }).catch(() => {});
    await tick();
  };
  return { fake, kv, platform, seen, sock, online };
}

/**
 * Gives the adapter the library's own sockets, connected to a local server that
 * never answers instead of to WhatsApp.
 * @param {TestContext} t
 * @param {ReturnType<typeof fakeBaileys>} fake
 * @returns {Promise<ReturnType<typeof baileys.makeWASocket>[]>}
 */
async function useLibrarySockets(t, fake) {
  const silent = createServer().listen(0, '127.0.0.1');
  t.after(() => silent.close());
  await once(silent, 'listening');
  const { port } = /** @type {AddressInfo} */ (silent.address());
  /** @type {ReturnType<typeof baileys.makeWASocket>[]} */
  const sockets = [];
  Object.assign(fake.lib, {
    /**
     * @param {baileys.UserFacingSocketConfig} config
     * @returns {ReturnType<typeof baileys.makeWASocket>}
     */
    makeWASocket: config => {
      const socket = baileys.makeWASocket({
        ...config,
        waWebSocketUrl: `ws://127.0.0.1:${port}`,
      });
      sockets.push(socket);
      return socket;
    },
  });
  return sockets;
}

describe('whatsapp auth state', () => {
  it('round-trips creds and signal keys through the kv store, buffers included', async () => {
    const kv = memoryKv();
    const first = await useKvAuthState(kv, baileys);
    assert.equal(first.isLinked(), false);
    first.state.creds.me = { id: `${BOT}@s.whatsapp.net` };
    await first.saveCreds();
    await first.state.keys.set({
      'pre-key': {
        1: { public: Buffer.from([1, 2, 3]), private: Buffer.from([4]) },
      },
    });
    await first.state.keys.set({ session: { 'a.0': Buffer.from('session') } });

    const second = await useKvAuthState(kv, baileys);
    assert.equal(second.isLinked(), true);
    assert.ok(Buffer.isBuffer(second.state.creds.noiseKey.public));
    assert.deepEqual(second.state.creds.noiseKey, first.state.creds.noiseKey);
    const keys = await second.state.keys.get('pre-key', ['1', '2']);
    assert.deepEqual(Object.keys(keys), ['1']);
    assert.deepEqual(keys[1].public, Buffer.from([1, 2, 3]));

    await second.state.keys.set({ 'pre-key': { 1: null } });
    const stored = await second.state.keys.get('pre-key', ['1']);
    assert.deepEqual(stored, {});
    await second.wipe();
    const left = await kv.keys();
    assert.deepEqual(left, []);
  });

  it('forgets the pairs of LID and number from earlier versions once, and stays linked with its encryption sessions', async () => {
    const kv = memoryKv();
    const earlier = await useKvAuthState(kv, baileys);
    earlier.state.creds.me = { id: `${BOT}@s.whatsapp.net` };
    await earlier.saveCreds();
    await earlier.state.keys.set({
      session: { '98765432101234_1.0': Buffer.from('session') },
      'sender-key': { [`${GROUP}::98765432101234_1::0`]: Buffer.from('key') },
      'device-list': { [ALICE]: ['0'] },
    });
    await kv.delete('wa:lid-pairs-cleared');
    const kept = new Map(kv.data);
    const pairs = {
      'lid-mapping': {
        [ALICE]: '98765432101234',
        '98765432101234_reverse': ALICE,
      },
    };
    await earlier.state.keys.set(pairs);
    assert.equal(kv.data.size, kept.size + 2);

    const upgraded = await useKvAuthState(kv, baileys);
    assert.equal(upgraded.isLinked(), true);
    const left = new Map(kv.data);
    left.delete('wa:lid-pairs-cleared');
    assert.deepEqual(left, kept);

    await upgraded.state.keys.set(pairs);
    const restarted = await useKvAuthState(kv, baileys);
    const stored = await restarted.state.keys.get('lid-mapping', [ALICE]);
    assert.deepEqual(stored, { [ALICE]: '98765432101234' });
  });

  it('stores everything as strings, so the kv store can encrypt it', async () => {
    const kv = memoryKv();
    const auth = await useKvAuthState(kv, baileys);
    await auth.saveCreds();
    for (const value of kv.data.values()) {
      assert.equal(typeof value, 'string');
    }
  });
});

describe('whatsapp platform', () => {
  it('does not start when it cannot go over the stanzas before Baileys', async () => {
    const { fake, platform } = await setup({ linked: true });
    const { makeWASocket } = fake.lib;
    Object.assign(fake.lib, {
      /**
       * @param {any} config
       * @returns {Omit<ReturnType<typeof makeWASocket>, 'ws'>}
       */
      makeWASocket: config => {
        const { ws, ...socket } = makeWASocket(config);
        assert.ok(ws);
        return socket;
      },
    });
    await assert.rejects(platform.start(), TypeError);
    await platform.stop();
  });

  it('offers a QR code for an unlinked session and connects once it is scanned', async () => {
    const { platform, seen, sock } = await setup();
    await platform.start();
    assert.equal(platform.status().status, 'connecting');
    sock().ev.emit('connection.update', { qr: '2@qr-one' });
    await waitUntil(() => platform.status().status === 'needs_pairing');
    assert.equal(platform.pairingState?.().qr, '2@qr-one');
    sock().link();
    await waitUntil(() => platform.status().status === 'connected');
    assert.equal(platform.status().account, BOT);
    assert.equal(platform.pairingState?.().qr, null);
    assert.deepEqual(
      seen.statuses.map(info => [info.status, info.reason, info.linked]),
      [
        ['connecting', 'pairing', false],
        ['needs_pairing', 'pairing', false],
        ['connected', null, true],
      ]
    );
    await platform.stop();
  });

  it('stays pairing while its window moves from one QR socket to the next', async () => {
    const { platform, fake, seen, sock } = await setup();
    await platform.start();
    sock().ev.emit('connection.update', { qr: '2@qr-one' });
    await waitUntil(() => platform.status().status === 'needs_pairing');
    sock().ev.emit('connection.update', closed(408));
    await waitUntil(() => fake.sockets.length === 2);
    assert.deepEqual(
      seen.statuses.map(info => [info.status, info.detail, info.reason]),
      [
        ['connecting', 'preparing a QR code', 'pairing'],
        [
          'needs_pairing',
          'scan the QR code with WhatsApp > Linked devices',
          'pairing',
        ],
        ['needs_pairing', 'waiting for a new QR code', 'pairing'],
        ['connecting', 'preparing a QR code', 'pairing'],
      ]
    );
    await platform.stop();
  });

  it('persists the link, so a restart connects without pairing', async () => {
    const { platform, kv, sock } = await setup();
    await platform.start();
    sock().link();
    await waitUntil(() => platform.status().status === 'connected');
    await platform.stop();
    const auth = await useKvAuthState(kv, baileys);
    assert.equal(auth.isLinked(), true);
  });

  it('restarts after 515 and backs off on transient drops', async () => {
    const { platform, fake, sock } = await setup({ linked: true });
    await platform.start();
    assert.deepEqual(
      [platform.status().status, platform.status().reason],
      ['connecting', null],
      'a linked session reconnects without pairing'
    );
    assert.equal(platform.status().linked, true);
    sock().open();
    sock().ev.emit('connection.update', closed(515));
    await waitUntil(() => fake.sockets.length === 2);
    sock().open();
    await waitUntil(() => platform.status().status === 'connected');
    sock().ev.emit('connection.update', closed(428));
    assert.equal(platform.status().status, 'connecting');
    assert.match(platform.status().detail ?? '', /code 428/);
    await waitUntil(() => fake.sockets.length === 3);
    await platform.stop();
  });

  it('stops and asks for pairing when WhatsApp logs the device out', async t => {
    const { platform, fake, kv, sock } = await setup({ linked: true });
    await platform.start();
    sock().open();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const pairingNeeded = new Promise(resolve => {
      platform.on('status', info => {
        if (info.status === 'needs_pairing') {
          resolve(info);
        }
      });
    });
    sock().ev.emit(
      'connection.update',
      closed(baileys.DisconnectReason.loggedOut)
    );
    const info = /** @type {any} */ (await pairingNeeded);
    assert.equal(info.reason, 'logged_out');
    assert.equal(info.linked, false);
    assert.equal(info.account, null, 'the number is no longer linked');
    t.mock.timers.runAll();
    await tick();
    assert.equal(fake.sockets.length, 1, 'no reconnect');
    const auth = await useKvAuthState(kv, baileys);
    assert.equal(auth.isLinked(), false);
    await platform.stop();
  });

  it('gives up when another client replaced the session', async () => {
    const { platform, fake, sock } = await setup({ linked: true });
    await platform.start();
    sock().open();
    sock().ev.emit('connection.update', closed(440));
    await waitUntil(() => platform.status().status === 'error');
    assert.match(platform.status().detail ?? '', /replaced/);
    assert.equal(fake.sockets.length, 1);
    await platform.stop();
  });

  it('does not keep QR sockets open outside a pairing window', async () => {
    const { platform, sock } = await setup({ timing: { pairWindowMs: 0 } });
    await platform.start();
    sock().ev.emit('connection.update', { qr: '2@qr' });
    await waitUntil(() => sock().ended);
    await tick();
    assert.equal(platform.status().status, 'needs_pairing');
    assert.equal(platform.status().detail, 'no phone linked yet');
    assert.equal(platform.status().reason, null, 'no window is open');
    await platform.stop();
  });

  it('asks for a phone-number code once per connection', async () => {
    const { platform, sock } = await setup();
    await platform.start();
    sock().ev.emit('connection.update', { qr: '2@qr' });
    const info = await platform.pairing?.({ phone: '+1 555 000 0000' });
    assert.equal(info?.code, 'ABCD1234');
    assert.ok((info?.expiresInSec ?? 0) > 100);
    const again = await platform.pairing?.({ phone: '+1 555 000 0000' });
    assert.equal(again?.code, 'ABCD1234');
    assert.deepEqual(sock().codes, ['15550000000']);
    await platform.stop();
  });

  it('is not linked while a requested pairing code waits, and opens a pairing window after a restart', async () => {
    const { platform, kv, sock } = await setup();
    await platform.start();
    sock().ev.emit('connection.update', { qr: '2@qr' });
    await platform.pairing?.({ phone: '+1 555 000 0000' });
    const pending = await useKvAuthState(kv, baileys);
    assert.equal(pending.isLinked(), false);
    await platform.stop();
    await platform.start();
    sock().ev.emit('connection.update', { qr: '2@qr-again' });
    await waitUntil(
      () =>
        platform.status().detail ===
        'scan the QR code with WhatsApp > Linked devices'
    );
    sock().ev.emit('connection.update', { connection: 'open' });
    await waitUntil(() => platform.status().status === 'connected');
    await platform.stop();
    const linked = await useKvAuthState(kv, baileys);
    assert.equal(
      linked.isLinked(),
      true,
      'an open connection counts as linked, pairing code or not'
    );
  });

  it('shows a new QR when the phone took the pairing code but the link failed', async () => {
    const { platform, fake, sock } = await setup();
    await platform.start();
    sock().ev.emit('connection.update', { qr: '2@qr' });
    await platform.pairing?.({ phone: '+1 555 000 0000' });
    // Baileys sets this once the phone answers, before the account arrives.
    sock().config.auth.creds.registered = true;
    sock().ev.emit('connection.update', closed(408));
    await waitUntil(() => fake.sockets.length === 2);
    sock().ev.emit('connection.update', { qr: '2@qr-again' });
    await waitUntil(() => platform.status().status === 'needs_pairing');
    assert.equal(platform.status().linked, false);
    assert.equal(platform.pairingState?.().qr, '2@qr-again');
    await platform.stop();
  });

  it('names a sender by the address they wrote from, whatever else the message and the lists say', async () => {
    const lidOnly = '55544433322211@lid';
    const { platform, seen, sock, online } = await setup({
      linked: true,
      participants: [
        { id: lidOnly, phoneNumber: `${ALICE}@s.whatsapp.net` },
        { id: `${ALICE}@s.whatsapp.net` },
      ],
      lids: { [lidOnly]: `${ALICE}:0@s.whatsapp.net` },
      accounts: { [ALICE]: ALICE_LID },
    });
    const alice = `${ALICE}@s.whatsapp.net`;
    const contextInfo = {
      stanzaId: 'OUT1',
      participant: ALICE_LID,
      remoteJid: alice,
      mentionedJid: [alice, ALICE_LID],
    };
    await platform.start();
    await online();
    /**
     * @param {string} text
     * @returns
     * {{ extendedTextMessage: { text: string; contextInfo: { stanzaId: string; participant: string; remoteJid: string; mentionedJid: string[]; }; }; }}
     */
    const claiming = text => ({ extendedTextMessage: { text, contextInfo } });
    sock().ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: {
            id: 'L1',
            remoteJid: GROUP,
            participant: lidOnly,
            participantAlt: alice,
          },
          message: claiming('in the group'),
        },
        {
          key: { id: 'L2', remoteJid: GROUP, participant: lidOnly },
          message: {
            reactionMessage: {
              text: '\u{1F44D}',
              key: {
                id: 'OUT1',
                remoteJid: GROUP,
                participant: `${BOT}@s.whatsapp.net`,
              },
            },
          },
        },
        {
          key: {
            id: 'L3',
            remoteJid: lidOnly.replace('@', ':7@'),
            remoteJidAlt: alice,
            participant: alice,
          },
          message: claiming('privately'),
        },
        {
          key: {
            id: 'L4',
            remoteJid: '15555550199@s.whatsapp.net',
            remoteJidAlt: ALICE_LID,
          },
          message: claiming('from a number'),
        },
        {
          key: { id: 'L5', remoteJid: ALICE_LID },
          message: { conversation: 'from alice' },
        },
      ],
    });
    await waitUntil(() => seen.messages.length === 4);
    assert.deepEqual(
      [...seen.messages, ...seen.reactions].map(({ sender }) => sender),
      [
        { platformId: lidOnly, displayName: null },
        { platformId: lidOnly, displayName: null },
        { platformId: '15555550199', displayName: null },
        { platformId: ALICE, displayName: null, lid: ALICE_LID },
        { platformId: lidOnly, displayName: null },
      ]
    );
    await platform.stop();
  });

  it('writes to a LID and mentions it, never the phone number with its digits', async () => {
    const lidOnly = '15555550123@lid';
    const { platform, sock } = await setup({
      linked: true,
      participants: [{ id: lidOnly }],
      accounts: { 15555550123: ALICE_LID },
    });
    await platform.start();
    sock().open();
    await platform.sendDm({ to: lidOnly, text: 'psst' });
    await platform.sendGroup({
      text: 'hello',
      mentions: [{ platformId: lidOnly, name: 'Alice' }],
    });
    const [dm, group] = sock().sent;
    assert.equal(dm.jid, lidOnly);
    assert.equal(group.content.text, 'hello\n@15555550123');
    assert.deepEqual(group.content.mentions, [lidOnly]);
    await assert.rejects(platform.sendDm({ to: '15555550123', text: 'x' }), {
      code: 'E_FORBIDDEN',
    });
    await platform.stop();
  });

  for (const group of [GROUP, null]) {
    it(`answers in the chat of a LID that WhatsApp has for the number ${group ? 'of a group member' : 'without a group'}`, async test => {
      const { platform, seen, sock, online } = await setup({
        linked: true,
        group,
        participants: [{ id: ALICE_LID }],
        lids: { [ALICE_LID]: '15555550199@s.whatsapp.net' },
        accounts: { [ALICE]: ALICE_LID },
      });
      test.after(() => platform.stop());
      await platform.start();
      await online();
      // Before Alice wrote anything, as after a restart.
      await platform.sendDm({ to: ALICE, text: 'a notice' });
      assert.equal(sock().sent[0].jid, `${ALICE}@s.whatsapp.net`);

      sock().ev.emit('messages.upsert', {
        type: 'notify',
        messages: [
          {
            key: { id: 'D1', remoteJid: ALICE_LID },
            message: { conversation: 'hi' },
          },
        ],
      });
      await waitUntil(() => seen.messages.length === 1);
      const [{ sender, chatId }] = seen.messages;
      assert.equal(sender.platformId, ALICE);
      await platform.sendDm({ to: ALICE, chatId, text: 'hello' });
      assert.equal(sock().sent[1].jid, ALICE_LID);
      await platform.sendDm({ to: ALICE_LID, chatId, text: 'by the LID' });
      assert.equal(sock().sent[2].jid, ALICE_LID);
    });
  }

  for (const group of [GROUP, null]) {
    it(`does not take a contact for the bot after the bot's phone wrote to them, ${group ? 'in a group channel' : 'without a group'}`, async test => {
      const { platform, seen, sock, online } = await setup({
        linked: true,
        group,
        participants: [{ id: ALICE_LID }],
        lids: { [ALICE_LID]: `${BOT}@s.whatsapp.net` },
        accounts: { [BOT]: '11111111111111@lid', 15555550101: '1@lid' },
      });
      test.after(() => platform.stop());
      await platform.start();
      await online();
      sock().ev.emit('messages.upsert', {
        type: 'notify',
        messages: [
          {
            key: {
              id: 'O1',
              remoteJid: ALICE_LID,
              remoteJidAlt: `${BOT}@s.whatsapp.net`,
              fromMe: true,
            },
            message: { conversation: "from the bot's phone" },
          },
          {
            key: { id: 'O2', remoteJid: ALICE_LID },
            message: { conversation: 'the answer' },
          },
        ],
      });
      await waitUntil(() => seen.messages.length === 1);
      const [{ sender, chatId, text }] = seen.messages;
      assert.deepEqual([text, sender.platformId], ['the answer', ALICE_LID]);

      for (const to of [BOT, '15555550101']) {
        for (const chat of [chatId, null]) {
          const dm = platform.sendDm({ to, chatId: chat, text: 'private' });
          if (group) {
            await assert.rejects(dm, { code: 'E_FORBIDDEN' });
          } else {
            await dm;
            assert.equal(sock().sent.at(-1).jid, `${to}@s.whatsapp.net`);
          }
        }
      }
      await platform.sendDm({ to: ALICE_LID, chatId, text: 'to the contact' });
      assert.equal(sock().sent.at(-1).jid, ALICE_LID);
    });
  }

  it('normalizes group messages: LID senders, mentions, quotes and voice notes', async () => {
    const { platform, seen, sock, online } = await setup({
      linked: true,
      accounts: { [ALICE]: ALICE_LID },
      participants: [
        {
          id: ALICE_LID,
          phoneNumber: `${ALICE}@s.whatsapp.net`,
          admin: 'admin',
        },
        { id: `${BOT}@s.whatsapp.net` },
      ],
    });
    await platform.start();
    await online();
    const sent = await platform.sendGroup({ text: 'question?' });
    sock().ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { id: 'IN1', remoteJid: GROUP, participant: ALICE_LID },
          pushName: 'Alice',
          messageTimestamp: 1_765_000_000,
          message: {
            extendedTextMessage: {
              text: '@15550000000 yes',
              contextInfo: {
                mentionedJid: [`${BOT}@s.whatsapp.net`],
                stanzaId: sent.messageId,
                participant: `${BOT}@s.whatsapp.net`,
                quotedMessage: { conversation: 'question?' },
              },
            },
          },
        },
        {
          key: { id: 'IN2', remoteJid: GROUP, participant: ALICE_LID },
          message: {
            audioMessage: {
              ptt: true,
              mimetype: 'audio/ogg; codecs=opus',
              fileLength: 11,
            },
          },
        },
        {
          key: {
            id: 'IN3',
            remoteJid: '120363000000000009@g.us',
            participant: ALICE_LID,
          },
          message: { conversation: 'x' },
        },
        {
          key: { id: 'IN4', remoteJid: GROUP, fromMe: true },
          message: { conversation: 'mine' },
        },
      ],
    });
    await waitUntil(() => seen.messages.length === 2);
    const [text, voice] = seen.messages;
    assert.equal(text.sender.platformId, ALICE);
    assert.equal(text.sender.displayName, 'Alice');
    assert.equal(text.mentionsBot, true);
    assert.equal(
      text.text,
      'yes',
      'the leading mention of the bot is dropped, as on the other platforms'
    );
    assert.deepEqual(text.quoted, {
      messageId: sent.messageId,
      text: 'question?',
      fromBot: true,
    });
    assert.equal(text.at, 1_765_000_000_000);
    assert.equal(voice.attachments[0].kind, 'voice');
    const data = await voice.attachments[0].download(100);
    assert.deepEqual(data, Buffer.from('voice-bytes'));
    await assert.rejects(voice.attachments[0].download(3), {
      code: 'E_INVALID',
    });
    await platform.stop();
  });

  // The library's own socket: only its event buffer shows what reaches the
  // adapter of a message that the phone hands over.
  it('ignores a message the phone hands over later, even without a request id, because the phone chooses its sender', async t => {
    const { proto } = baileys;
    const { Type } = proto.Message.ProtocolMessage;
    const participant = `${ALICE}@s.whatsapp.net`;
    const { fake, platform, seen } = await setup({ linked: true });
    const sockets = await useLibrarySockets(t, fake);
    await platform.start();
    t.after(() => platform.stop());

    await sockets[0].upsertMessage(
      {
        key: { id: 'P1', remoteJid: `${BOT}@s.whatsapp.net`, fromMe: true },
        message: {
          protocolMessage: {
            type: Type.PEER_DATA_OPERATION_REQUEST_RESPONSE_MESSAGE,
            peerDataOperationRequestResponseMessage: {
              peerDataOperationResult: [GROUP, participant].map(remoteJid => ({
                placeholderMessageResendResponse: {
                  webMessageInfoBytes: proto.WebMessageInfo.encode({
                    key: { id: 'IN1', remoteJid, participant },
                    message: { conversation: 'invented' },
                  }).finish(),
                },
              })),
            },
          },
        },
      },
      'notify'
    );
    // Another id first: the library merges messages with one id that arrive
    // together, which would hide the invented one.
    for (const [id, conversation] of [
      ['IN2', 'from alice'],
      ['IN1', 'sent again'],
    ]) {
      await sockets[0].upsertMessage(
        {
          key: { id, remoteJid: GROUP, participant },
          message: { conversation },
        },
        'notify'
      );
      await waitUntil(() => seen.messages.at(-1)?.text === conversation);
    }
    assert.deepEqual(
      seen.messages.map(message => message.text),
      ['from alice', 'sent again']
    );
  });

  it('does not believe the phone number an incoming call claims for its caller', async t => {
    const { fake, kv, platform, seen } = await setup({
      linked: true,
      group: null,
    });
    const sockets = await useLibrarySockets(t, fake);
    await platform.start();
    t.after(() => platform.stop());
    const [{ ev, ws, upsertMessage }] = sockets;
    const called = new Promise(resolve => {
      ev.on('call', resolve);
    });

    ws.emit('CB:call', {
      tag: 'call',
      attrs: { id: 'C1', from: ALICE_LID },
      content: [
        {
          tag: 'offer',
          attrs: {
            'call-id': 'CALL1',
            'call-creator': ALICE_LID,
            caller_pn: `${ALICE}@s.whatsapp.net`,
          },
        },
      ],
    });
    await called;
    const keys = await kv.keys();
    assert.deepEqual(
      keys.filter(key => key.startsWith('wa:key:lid-mapping:')),
      []
    );

    for (const [remoteJid, conversation] of [
      [ALICE_LID, 'from the caller'],
      ['15555550101@s.whatsapp.net', 'from bob'],
    ]) {
      await upsertMessage(
        { key: { id: conversation, remoteJid }, message: { conversation } },
        'notify'
      );
    }
    await waitUntil(() => seen.messages.at(-1)?.text === 'from bob');
    assert.deepEqual(
      seen.messages.map(message => message.sender.platformId),
      [ALICE_LID, '15555550101']
    );
  });

  it('turns reaction messages into reactions', async () => {
    const { platform, seen, sock } = await setup({ linked: true });
    await platform.start();
    sock().open();
    sock().ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: {
            id: 'R1',
            remoteJid: GROUP,
            participant: `${ALICE}@s.whatsapp.net`,
          },
          message: {
            reactionMessage: {
              text: '\u{1F44D}',
              key: { id: 'OUT1', participant: `${BOT}@s.whatsapp.net` },
            },
          },
        },
      ],
    });
    await waitUntil(() => seen.reactions.length === 1);
    assert.deepEqual(
      { ...seen.reactions[0], at: 0 },
      {
        chatKind: 'group',
        chatId: GROUP,
        messageId: 'OUT1',
        sender: { platformId: ALICE, displayName: null },
        emoji: '\u{1F44D}',
        at: 0,
      }
    );
    await platform.stop();
  });

  it("takes a group reaction or quote only of the bot's own message", async () => {
    const { platform, seen, sock, online } = await setup({ linked: true });
    await platform.start();
    await online();
    const sent = await platform.sendGroup({ text: 'question?' });
    const eve = '15555550199@s.whatsapp.net';
    const key = { remoteJid: GROUP, participant: `${ALICE}@s.whatsapp.net` };
    /**
     * @param {string} id
     * @param {string} author
     * @returns {object} A reaction of Alice to that author's message
     */
    const reaction = (id, author) => ({
      key: { ...key, id },
      message: {
        reactionMessage: {
          text: '\u{1F44D}',
          key: { id: sent.messageId, participant: author },
        },
      },
    });
    sock().ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        reaction('R1', eve),
        {
          key: { ...key, id: 'Q1' },
          message: {
            extendedTextMessage: {
              text: 'yes',
              contextInfo: { stanzaId: sent.messageId, participant: eve },
            },
          },
        },
        reaction('R2', `${BOT}@s.whatsapp.net`),
      ],
    });
    await waitUntil(
      () => seen.reactions.length > 0 && seen.messages.length > 0
    );
    assert.equal(seen.reactions.length, 1);
    assert.equal(seen.messages[0]?.quoted?.fromBot, false);
    await platform.stop();
  });

  it('mentions by number, quotes inbound messages and only DMs group members', async () => {
    const { platform, sock } = await setup({
      linked: true,
      participants: [{ id: `${ALICE}@s.whatsapp.net` }],
    });
    await platform.start();
    sock().open();
    sock().ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: {
            id: 'IN9',
            remoteJid: GROUP,
            participant: `${ALICE}@s.whatsapp.net`,
          },
          message: { conversation: 'hi' },
        },
      ],
    });
    await tick();
    await platform.sendGroup({
      text: 'hello',
      mentions: [{ platformId: ALICE, name: 'Alice' }],
      replyTo: 'IN9',
    });
    const [group] = sock().sent;
    assert.equal(group.jid, GROUP);
    assert.equal(group.content.text, `hello\n@${ALICE}`);
    assert.deepEqual(group.content.mentions, [`${ALICE}@s.whatsapp.net`]);
    assert.equal(group.opts.quoted.key.id, 'IN9');
    await platform.sendDm({ to: ALICE, text: 'psst' });
    assert.equal(sock().sent[1].jid, `${ALICE}@s.whatsapp.net`);
    await assert.rejects(platform.sendDm({ to: '15559999999', text: 'x' }), {
      code: 'E_FORBIDDEN',
    });
    const reacted = await platform.react({
      chatId: GROUP,
      messageId: 'IN9',
      emoji: '\u{1F4E8}',
    });
    assert.equal(reacted, true);
    assert.equal(sock().sent.at(-1).content.react.key.id, 'IN9');
    await platform.stop();
  });

  for (const [chatId, expected] of [
    [`${ALICE}:3@s.whatsapp.net`, `${ALICE}:3@s.whatsapp.net`],
    [ALICE_LID, `${ALICE}@s.whatsapp.net`],
    [GROUP, `${ALICE}@s.whatsapp.net`],
    ['15555550199@s.whatsapp.net', `${ALICE}@s.whatsapp.net`],
    ['98765432109999@lid', `${ALICE}@s.whatsapp.net`],
    ['98765432108888@lid', `${ALICE}@s.whatsapp.net`],
  ]) {
    it(`only reuses a stored WhatsApp DM address that names the linked number: ${chatId}`, async test => {
      const { platform, sock, online } = await setup({
        linked: true,
        group: null,
        accounts: { [ALICE]: '98765432107777@lid' },
        lids: {
          [ALICE_LID]: `${ALICE}@s.whatsapp.net`,
          '98765432109999@lid': '15555550199@s.whatsapp.net',
        },
      });
      test.after(() => platform.stop());
      await platform.start();
      await online();
      await platform.sendDm({ to: ALICE, chatId, text: 'Private reply' });
      assert.equal(sock().sent[0].jid, expected);
    });
  }

  it('keeps private sends out of the Baileys retry cache', async test => {
    const { platform, sock } = await setup({ linked: true, group: null });
    test.after(() => platform.stop());
    await platform.start();
    sock().open();
    const { config } = sock();
    const settings = { ...baileys.DEFAULT_CONNECTION_CONFIG, ...config };
    const manager = settings.enableRecentMessageCache
      ? new MessageRetryManager(silentLog, settings.maxMsgRetryCount)
      : undefined;
    const sent = await platform.sendDm({
      to: ALICE,
      text: 'Private alert',
      dispatch: start => start(),
    });
    const [{ jid, content }] = sock().sent;
    manager?.addRecentMessage(jid, sent.messageId, {
      conversation: content.text,
    });
    const stored = await settings.getMessage({
      remoteJid: jid,
      id: sent.messageId,
    });
    assert.equal(stored, undefined);
    assert.equal(manager?.getRecentMessage(jid, sent.messageId), undefined);
  });

  it('lists groups and members', async () => {
    const { platform, sock } = await setup({
      linked: true,
      participants: [
        {
          id: ALICE_LID,
          phoneNumber: `${ALICE}@s.whatsapp.net`,
          admin: 'superadmin',
        },
      ],
    });
    await platform.start();
    sock().open();
    const groups = await platform.listGroups();
    assert.deepEqual(
      groups.map(group => group.name),
      ['Another', 'Team']
    );
    const members = await platform.listMembers();
    assert.deepEqual(members, [
      { platformId: ALICE, displayName: null, admin: true },
    ]);
    await platform.stop();
  });

  it('refuses to send while disconnected', async () => {
    const { platform } = await setup({ linked: true });
    await platform.start();
    await assert.rejects(platform.sendGroup({ text: 'x' }), {
      code: 'E_UNAVAILABLE',
    });
    await platform.stop();
  });

  it('logs out and wipes the session', async () => {
    const { platform, kv, sock } = await setup({ linked: true });
    await platform.start();
    sock().open();
    const first = sock();
    await platform.logout?.();
    assert.equal(first.loggedOut, true);
    assert.equal(platform.status().status, 'needs_pairing');
    assert.equal(platform.status().reason, 'logged_out');
    assert.equal(platform.status().linked, false);
    assert.equal(platform.status().account, null);
    const auth = await useKvAuthState(kv, baileys);
    assert.equal(auth.isLinked(), false);
    await platform.stop();
  });
});
