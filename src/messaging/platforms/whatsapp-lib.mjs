import { DAY_MS, HOUR_MS, MINUTE_MS } from '#core/constants.mjs';
import { unavailable } from '#core/errors.mjs';
import { withTimeout } from '#core/schedule.mjs';

import { isLidJid, isPhoneJid, jidOf, lidOf, userOf } from './whatsapp-jid.mjs';

/** @import { BinaryNode, WASocket } from '@whiskeysockets/baileys' */
/** @import { Logger } from 'pino' */
/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { KvAuthState } from './whatsapp-auth.mjs' */

/**
 * How WhatsApp behaves for linked devices (observed in December 2026): an
 * unlinked connection lives about 160 s and takes its pairing code with it;
 * each new code cancels the previous one; a 515 right after linking is normal
 * (restart); a 401 on a never-linked socket is normal too and its half-written
 * state must be wiped; after a real link a 401 means WhatsApp logged the device
 * out and reconnecting is pointless until someone pairs again.
 */
export const DEFAULT_TIMING = Object.freeze({
  socketLifeMs: 150_000,
  codeMinLeftMs: 45_000,
  pairWindowMs: 5 * MINUTE_MS,
  pairWaitMs: 70_000,
  pollMs: 500,
  restartDelayMs: 500,
  unlinkedRetryMs: 1000,
  backoffBaseMs: 2000,
  backoffMaxMs: MINUTE_MS,
  versionTimeoutMs: 10_000,
  memberCacheMs: 5 * MINUTE_MS,
  numberCheckMs: 10_000,
  numberAskMs: 10_000,
  numberRetryMs: MINUTE_MS,
  numberMissingMs: HOUR_MS,
  numberRefreshMs: DAY_MS,
  numberKeepMs: 2 * DAY_MS,
});

/**
 * Linked-device sessions present themselves as a desktop browser; this one is
 * known to pair.
 */
const BROWSER = ['Ubuntu', 'Chrome', '22.04.4'];

/**
 * Loads Baileys, with its socket factory wherever this build exports it.
 *
 * @returns {Promise<any>} The Baileys module
 */
export const importBaileys = async () => {
  const module = await import('@whiskeysockets/baileys');

  return { ...module, makeWASocket: module.makeWASocket ?? module.default };
};

/**
 * Fetches the current WhatsApp Web version; a failure means Baileys' own.
 *
 * @param {any} lib - Baileys
 * @returns {Promise<{ version?: number[] } | undefined>} The latest version, or
 * undefined
 */
const fetchVersion = async lib => {
  try {
    return await lib.fetchLatestBaileysVersion();
  } catch {
    return undefined;
  }
};

/**
 * The current WhatsApp Web version, when Baileys can fetch it in time.
 *
 * @param {any} lib - Baileys
 * @param {number} timeoutMs - Longest wait
 * @returns {Promise<number[] | undefined>} The version, or undefined to use
 * Baileys' own
 */
export const latestVersion = async (lib, timeoutMs) => {
  if (!lib.fetchLatestBaileysVersion) {
    return undefined;
  }

  const result = await withTimeout(fetchVersion(lib), timeoutMs);

  return result?.version;
};

/** Chats whose messages name their sender in `participant`, not in `from`. */
const SHARED_CHAT = /@(?:g\.us|broadcast)$/;

/** Attributes that give somebody's phone number or LID. */
const NUMBER_OR_LID = /_(?:pn|lid)$/;

/**
 * Leaves on a stanza only what WhatsApp's servers say about its sender: the
 * sender's own address, and beside a LID the phone number, or beside a number
 * the LID.
 *
 * @param {BinaryNode} stanza - The stanza, changed in place
 * @returns {void}
 */
const keepSender = ({ attrs }) => {
  const shared = SHARED_CHAT.test(attrs.from ?? '');
  const own = (shared ? attrs.participant : attrs.from) ?? '';
  const byLid = own.endsWith('lid');
  const beside = `${shared ? 'participant' : 'sender'}_${byLid ? 'pn' : 'lid'}`;
  const isOther = byLid ? isPhoneJid : isLidJid;

  for (const [name, value] of Object.entries(attrs)) {
    if (NUMBER_OR_LID.test(name) && !(name === beside && isOther(value))) {
      delete attrs[name];
    }
  }

  delete attrs.addressing_mode;

  if (!shared) {
    delete attrs.participant;
  }
};

/**
 * The pairs of phone number and LID in an answer, which may carry them either
 * way round. Only a number that was asked for counts, and only with one LID
 * that no other number has.
 *
 * @param {string[]} phones - The numbers asked for, digits only
 * @param {Record<string, unknown>[]} list - The answer
 * @returns {Map<string, string>} Phone digits by LID
 */
const pairsOf = (phones, list) => {
  const asked = new Set(phones);
  const pairs = list
    .map(({ id, lid }) => /** @type {string[]} */ ([id, lid]))
    .map(jids => ({
      phone: userOf(jids.find(isPhoneJid)),
      lid: lidOf(jids.find(isLidJid)),
    }))
    .filter(({ phone, lid }) => lid && asked.has(phone));

  return new Map(
    pairs
      .filter(({ phone, lid }) =>
        pairs.every(other => (other.phone === phone) === (other.lid === lid))
      )
      .map(({ phone, lid }) => [lid, phone])
  );
};

/**
 * Asks WhatsApp's servers which LIDs phone numbers have, and no list kept
 * here.
 *
 * @param {WASocket} socket - The connected socket
 * @param {string[]} phones - Phone digits
 * @param {number} timeoutMs - Longest wait
 * @returns {Promise<Map<string, string>>} Phone digits by LID, without the
 * numbers that have none
 * @throws {VespiaryError} E_UNAVAILABLE when no answer comes in time
 */
export const askLids = async (socket, phones, timeoutMs) => {
  if (phones.length === 0) {
    return new Map();
  }

  const { USyncQuery, USyncUser } = await importBaileys();
  const query = new USyncQuery().withContext('background').withLIDProtocol();

  for (const phone of phones) {
    query.withUser(new USyncUser().withId(jidOf(phone)));
  }

  const answer = await withTimeout(socket.executeUSyncQuery(query), timeoutMs);

  if (!answer) {
    throw unavailable('WhatsApp gave no answer in time');
  }

  return pairsOf(phones, answer.list);
};

/**
 * Drops messages that the phone hands over later, because the phone chooses
 * their sender. Only the `requestId` key marks one: the phone also chooses its
 * value, and Baileys' event buffer drops an empty one before any listener runs.
 *
 * @param {WASocket['ev']} ev - The socket's events
 * @param {Logger} logger - Logger
 * @returns {void}
 */
const dropPhoneMessages = (ev, logger) => {
  const emit = ev.emit.bind(ev);

  /**
   * Emits an event, unless it is a message from the phone.
   *
   * @type {typeof ev.emit}
   */
  ev.emit = (event, data) => {
    if (event === 'messages.upsert' && 'requestId' in data) {
      logger.warn('whatsapp message handed over by the phone ignored');

      return false;
    }

    return emit(event, data);
  };
};

/**
 * Creates a linked-device socket over a stored session.
 *
 * @param {any} lib - Baileys
 * @param {{ auth: KvAuthState, version: number[] | undefined, logger: Logger }}
 * options - Session, version and logger
 * @returns {WASocket} The socket
 */
export const makeSocket = (lib, { auth, version, logger }) => {
  const keys = lib.makeCacheableSignalKeyStore
    ? lib.makeCacheableSignalKeyStore(auth.state.keys, logger)
    : auth.state.keys;

  const socket = lib.makeWASocket({
    ...(version ? { version } : {}),
    auth: { creds: auth.state.creds, keys },
    logger,
    browser: BROWSER,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    // Cached resends bypass both getMessage and the dispatch guard.
    enableRecentMessageCache: false,
    /**
     * Messages are not stored, so retries of old ones cannot be served.
     *
     * @returns {Promise<undefined>} Always undefined
     */
    getMessage: async () => undefined,
  });

  // Both lead to the handler that reads the sender off a stanza. Baileys
  // listens already, so this goes in front.
  socket.ws.prependListener('CB:message', keepSender);
  socket.ws.prependListener('CB:status', keepSender);
  dropPhoneMessages(socket.ev, logger);

  return socket;
};
