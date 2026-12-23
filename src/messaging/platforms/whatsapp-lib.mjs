import { withTimeout } from '#core/schedule.mjs';

/** @import { WASocket } from '@whiskeysockets/baileys' */
/** @import { Logger } from 'pino' */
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
  pairWindowMs: 5 * 60_000,
  pairWaitMs: 70_000,
  pollMs: 500,
  restartDelayMs: 500,
  unlinkedRetryMs: 1000,
  backoffBaseMs: 2000,
  backoffMaxMs: 60_000,
  versionTimeoutMs: 10_000,
  memberCacheMs: 5 * 60_000,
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

/**
 * Drops messages that the phone hands over later, because the phone chooses
 * their sender. Only the `requestId` key marks one: the phone also chooses its
 * value, and Baileys' event buffer drops it before any listener runs.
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

  dropPhoneMessages(socket.ev, logger);

  return socket;
};
