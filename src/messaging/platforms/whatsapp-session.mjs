import { setTimeout as sleep } from 'node:timers/promises';

import { unavailable } from '#core/errors.mjs';

import {
  WHATSAPP_BACKOFF_MAX_DOUBLINGS,
  WHATSAPP_QR_WAIT_MAX_MS,
} from '../constants.mjs';
import { runDetached } from '../task-runners.mjs';
import { useKvAuthState } from './whatsapp-auth.mjs';
import { statusCodeOf, userOf } from './whatsapp-jid.mjs';
import {
  DEFAULT_TIMING,
  importBaileys,
  latestVersion,
  makeSocket,
} from './whatsapp-lib.mjs';

/**
 * @import {
 *   ConnectionState,
 *   WAMessage,
 *   WASocket,
 * } from '@whiskeysockets/baileys'
 */
/** @import { Logger } from 'pino' */
/** @import { PairingInfo, ScopedKv } from '../types.d.ts' */
/** @import { PlatformBase } from './base.mjs' */
/** @import { KvAuthState } from './whatsapp-auth.mjs' */

/**
 * Codes after which reconnecting cannot help (another client took over, or the
 * account is banned/forbidden).
 */
const FATAL = new Map([
  [440, 'another WhatsApp Web client replaced this session'],
  [403, 'WhatsApp refused this account'],
]);
// The status itself says to pair, and where depends on who reads it: the
// dashboard's Pair button or `messaging pair`.
const NOT_LINKED = 'no phone linked yet';
const LOGGED_OUT = 'logged out by WhatsApp; pair again';
// While a pairing window is open, the status reason is `pairing`, so the
// dashboard keeps the QR code at hand from one socket to the next.
const SCAN = 'scan the QR code with WhatsApp > Linked devices';
const NEW_QR = 'waiting for a new QR code';
const ENTER_CODE =
  'enter the pairing code in WhatsApp > Linked devices > Link with phone number';

/** @typedef {Record<keyof typeof DEFAULT_TIMING, number>} Timing */

/**
 * @typedef {object} SessionDeps
 * @property {PlatformBase} platform - Receives status and account changes
 * @property {ScopedKv} kv - Holds the session
 * @property {Logger} log - Logger
 * @property {any} lib - Baileys override for tests, with an optional `timing`
 * @property {(msg: WAMessage) => void} onMessage - Takes every notified message
 * @property {() => void} onReset - Called when the session is wiped
 */

/**
 * One linked-device connection to WhatsApp: socket lifecycle, reconnects with
 * backoff and pairing.
 */
export class WhatsAppSession {
  /** @type {Timing} */
  timing;
  #platform;
  #kv;
  #log;
  #libLog;
  #onMessage;
  #onReset;
  /** @type {any} */
  #baileys;
  /** @type {KvAuthState | null} */
  #auth = null;
  /** @type {WASocket | null} */
  #sock = null;
  #generation = 0;
  #stopping = true;
  #attempt = 0;
  #socketStartedAt = 0;
  #pairUntil = 0;
  /** @type {string | null} */
  #lastQr = null;
  /** @type {string | null} */
  #pairingCode = null;
  /** @type {string | null} */
  #wantCodeFor = null;
  /** @type {NodeJS.Timeout | null} */
  #reconnectTimer = null;

  /**
   * Creates a stopped session.
   *
   * @param {SessionDeps} deps - Platform, kv, logger, Baileys override and
   * callbacks
   */
  constructor({ platform, kv, log, lib, onMessage, onReset }) {
    this.#platform = platform;
    this.#kv = kv;
    this.#log = log;
    this.#onMessage = onMessage;
    this.#onReset = onReset;
    this.#baileys = lib ?? null;
    this.timing = { ...DEFAULT_TIMING, ...lib?.timing };
    this.#libLog = log.child(
      { component: 'baileys' },
      { level: log.levelVal > 40 ? log.level : 'warn' }
    );
  }

  /** @returns {WASocket | null} The current socket */
  get socket() {
    return this.#sock;
  }

  /** @returns {boolean} True until `start` and after `stop` */
  get stopped() {
    return this.#stopping;
  }

  /**
   * The open socket.
   *
   * @returns {WASocket} The socket
   * @throws {VespiaryError} E_UNAVAILABLE unless connected
   */
  openSocket() {
    if (!this.#sock || !this.#connected()) {
      throw unavailable('WhatsApp is not connected');
    }

    return this.#sock;
  }

  /**
   * Streams a message's media, decrypted.
   *
   * @param {WAMessage} msg - The message
   * @returns {Promise<AsyncIterable<Uint8Array>>} The media stream
   */
  downloadMedia(msg) {
    return this.#baileys.downloadMediaMessage(
      msg,
      'stream',
      {},
      { logger: this.#libLog, reuploadRequest: this.#sock?.updateMediaMessage }
    );
  }

  /**
   * Loads the session and connects; an unlinked session opens a pairing window.
   *
   * @returns {Promise<void>}
   */
  async start() {
    this.#stopping = false;

    if (!this.#baileys) {
      this.#baileys = await importBaileys();
    }

    this.#auth = await useKvAuthState(this.#kv, this.#baileys);

    if (!this.#auth.isLinked()) {
      this.#pairUntil = Date.now() + this.timing.pairWindowMs;
    }

    await this.#connect();
  }

  /**
   * Closes the socket and cancels reconnects.
   *
   * @returns {Promise<void>}
   */
  async stop() {
    this.#stopping = true;
    this.#clearReconnect();

    const sock = this.#sock;

    this.#sock = null;
    this.#generation += 1;

    if (sock) {
      await sock.end(undefined);
    }
  }

  /**
   * Opens a pairing window and waits for a QR, or a code when a phone number is
   * given.
   *
   * @param {string} phone - Phone digits, or empty for a QR
   * @returns {Promise<PairingInfo>} The pairing state
   */
  async pair(phone) {
    if (this.#stopping) {
      throw unavailable('whatsapp channel is not running');
    }

    if (this.#auth?.isLinked() && this.#connected()) {
      return this.pairingInfo();
    }

    this.#pairUntil = Date.now() + this.timing.pairWindowMs;

    if (!this.#sock) {
      this.#clearReconnect();
      await this.#connect();
    }

    if (phone) {
      await this.#requestCode(phone);
    } else {
      await this.#waitForQr();
    }

    return this.pairingInfo();
  }

  /**
   * The current QR or code and how long it stays valid.
   *
   * @returns {PairingInfo} The pairing state
   */
  pairingInfo() {
    const { status } = this.#platform.status();
    const connected = status === 'connected';
    const left = Math.max(0, Math.round(this.#socketLifeLeft() / 1000));

    return {
      status,
      qr: connected ? null : this.#lastQr,
      code: connected ? null : this.#pairingCode,
      expiresInSec:
        connected || (!this.#lastQr && !this.#pairingCode) ? null : left,
    };
  }

  /**
   * Unlinks the device and forgets the session.
   *
   * @returns {Promise<void>}
   */
  async logout() {
    const sock = this.#sock;

    if (sock) {
      try {
        await sock.logout();
      } catch (error) {
        this.#log.debug({ err: error }, 'whatsapp logout request failed');
      }
    }

    this.#sock = null;
    this.#generation += 1;
    this.#clearReconnect();
    await this.#resetAuth();
    this.#lastQr = null;
  }

  /**
   * Whether the platform is connected.
   *
   * @returns {boolean} True when connected
   */
  #connected() {
    return this.#platform.status().status === 'connected';
  }

  /**
   * How much of the current unlinked socket's life is left.
   *
   * @returns {number} Milliseconds, possibly negative
   */
  #socketLifeLeft() {
    return this.timing.socketLifeMs - (Date.now() - this.#socketStartedAt);
  }

  /**
   * Whether a pairing window is open.
   *
   * @returns {boolean} True while pairing
   */
  #pairingOpen() {
    return Date.now() < this.#pairUntil;
  }

  /**
   * Creates a socket, unless one exists or the session stopped.
   *
   * @returns {Promise<void>}
   */
  async #connect() {
    if (this.#stopping || this.#sock) {
      return;
    }

    if (!this.#auth) {
      this.#auth = await useKvAuthState(this.#kv, this.#baileys);
    }

    const linked = this.#auth.isLinked();

    this.#platform.setLinked(linked);
    this.#platform.setStatus(
      'connecting',
      linked ? null : 'preparing a QR code',
      linked || !this.#pairingOpen() ? null : 'pairing'
    );

    const version = await latestVersion(
      this.#baileys,
      this.timing.versionTimeoutMs
    );

    if (this.#stopping || this.#sock) {
      return;
    }

    this.#generation += 1;
    this.#sock = this.#createSocket(this.#auth, version);
    this.#socketStartedAt = Date.now();
    this.#lastQr = null;
  }

  /**
   * Creates a socket and wires its events; events of an older socket are
   * ignored.
   *
   * @param {KvAuthState} auth - The session
   * @param {number[] | undefined} version - WhatsApp Web version
   * @returns {WASocket} The socket
   */
  #createSocket(auth, version) {
    const gen = this.#generation;
    /** @type {WASocket} */
    const socket = makeSocket(this.#baileys, {
      auth,
      version,
      logger: this.#libLog,
    });

    socket.ev.on('creds.update', () =>
      runDetached(
        () => auth.saveCreds(),
        error => this.#log.error({ err: error }, 'whatsapp creds not saved')
      )
    );
    socket.ev.on('connection.update', update =>
      runDetached(
        () => this.#onConnectionUpdate(update, gen),
        error =>
          this.#log.warn({ err: error }, 'whatsapp connection update failed')
      )
    );
    socket.ev.on('messages.upsert', upsert => {
      if (gen === this.#generation && upsert.type === 'notify') {
        for (const msg of upsert.messages ?? []) {
          this.#onMessage(msg);
        }
      }
    });

    return socket;
  }

  /**
   * Follows the socket's connection: QR codes, open and close.
   *
   * @param {Partial<ConnectionState>} update - The update
   * @param {number} gen - The generation of the socket it came from
   * @returns {Promise<void>}
   */
  async #onConnectionUpdate(update, gen) {
    const auth = this.#auth;

    if (gen !== this.#generation || !auth) {
      return;
    }

    if (update.qr && !auth.isLinked()) {
      const shown = await this.#onQr(update.qr);

      if (!shown) {
        return;
      }
    }

    if (update.connection === 'open') {
      await this.#onOpen(auth);
    } else if (update.connection === 'close') {
      await this.#onClose(auth, statusCodeOf(update.lastDisconnect?.error));
    }
  }

  /**
   * Shows a new QR while a pairing window is open; outside one, the QR socket
   * is closed.
   *
   * @param {string} qr - The QR payload
   * @returns {Promise<boolean>} False when the socket was closed instead
   */
  async #onQr(qr) {
    this.#lastQr = qr;

    if (!this.#pairingOpen()) {
      this.#platform.setStatus('needs_pairing', NOT_LINKED);
      await this.#sock?.end(undefined);

      return false;
    }

    this.#platform.setStatus('needs_pairing', SCAN, 'pairing');

    return true;
  }

  /**
   * Records an opened connection: the session is linked from now on.
   *
   * @param {KvAuthState} auth - The session
   * @returns {Promise<void>}
   */
  async #onOpen(auth) {
    this.#attempt = 0;
    this.#lastQr = null;
    this.#pairingCode = null;
    this.#wantCodeFor = null;
    this.#pairUntil = 0;
    this.#platform.setAccount(userOf(this.#sock?.user?.id) || null);
    this.#platform.setLinked(true);
    this.#platform.setStatus('connected');
    await auth.markLinked();
  }

  /**
   * Decides what a closed connection means: logged out, fatal, a restart, an
   * expired QR or a drop to retry.
   *
   * @param {KvAuthState} auth - The session
   * @param {number | null} code - The disconnect code
   * @returns {Promise<void>}
   */
  async #onClose(auth, code) {
    this.#sock = null;
    this.#pairingCode = null;

    if (this.#stopping) {
      return;
    }

    const { DisconnectReason } = this.#baileys;
    const linked = auth.isLinked();
    const fatal = code === null ? undefined : FATAL.get(code);

    this.#log.info({ code, linked }, 'whatsapp connection closed');

    if (code === DisconnectReason.loggedOut && linked) {
      await this.#resetAuth();
      this.#platform.setStatus('needs_pairing', LOGGED_OUT, 'logged_out');
    } else if (fatal) {
      this.#platform.setStatus('error', fatal);
    } else if (code === DisconnectReason.restartRequired) {
      this.#scheduleConnect(this.timing.restartDelayMs);
    } else if (linked) {
      this.#retry(code);
    } else {
      await this.#onUnlinkedClose();
    }
  }

  /**
   * An unlinked socket closed (its QR expired): wipe the half-written state,
   * and show a new QR while pairing.
   *
   * @returns {Promise<void>}
   */
  async #onUnlinkedClose() {
    await this.#resetAuth();

    if (this.#pairingOpen()) {
      this.#platform.setStatus('needs_pairing', NEW_QR, 'pairing');
      this.#scheduleConnect(this.timing.unlinkedRetryMs);

      return;
    }

    this.#lastQr = null;
    this.#platform.setStatus('needs_pairing', NOT_LINKED);
  }

  /**
   * Reconnects a linked session with exponential backoff.
   *
   * @param {number | null} code - The disconnect code
   * @returns {void}
   */
  #retry(code) {
    const { backoffBaseMs, backoffMaxMs } = this.timing;

    this.#attempt += 1;

    const delay = Math.min(
      backoffMaxMs,
      backoffBaseMs *
        2 ** Math.min(this.#attempt - 1, WHATSAPP_BACKOFF_MAX_DOUBLINGS)
    );

    this.#platform.setStatus(
      'connecting',
      `connection lost (code ${code ?? 'unknown'}), retrying in ${Math.round(delay / 1000)} s`
    );
    this.#scheduleConnect(delay);
  }

  /**
   * Cancels a scheduled reconnect.
   *
   * @returns {void}
   */
  #clearReconnect() {
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer);
    }

    this.#reconnectTimer = null;
  }

  /**
   * Reconnects after `delayMs`.
   *
   * @param {number} delayMs - The delay
   * @returns {void}
   */
  #scheduleConnect(delayMs) {
    this.#clearReconnect();
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      runDetached(
        () => this.#connect(),
        error => {
          this.#log.warn({ err: error }, 'whatsapp reconnect failed');
          this.#platform.setStatus('error', String(error));
        }
      );
    }, delayMs);
    this.#reconnectTimer.unref?.();
  }

  /**
   * Wipes the session and starts a fresh one, which no phone is linked to.
   *
   * @returns {Promise<void>}
   */
  async #resetAuth() {
    await this.#auth?.wipe();
    this.#auth = await useKvAuthState(this.#kv, this.#baileys);
    this.#onReset();
  }

  /**
   * A phone-number code is valid for the whole life of one unlinked connection,
   * so ask once per connection and only when enough of it is left to type the
   * code.
   *
   * @param {string} phone - Phone digits
   * @returns {Promise<void>}
   */
  async #requestCode(phone) {
    const deadline = Date.now() + this.timing.pairWaitMs;

    while (Date.now() < deadline && !this.#stopping && !this.#connected()) {
      if (this.#pairingCode && this.#wantCodeFor === phone) {
        return;
      }

      const sock = this.#sock;

      if (
        sock &&
        this.#lastQr &&
        this.#socketLifeLeft() > this.timing.codeMinLeftMs
      ) {
        this.#pairingCode = await sock.requestPairingCode(phone);
        this.#wantCodeFor = phone;
        this.#platform.setStatus('needs_pairing', ENTER_CODE, 'pairing');

        return;
      }

      if (!sock && !this.#reconnectTimer) {
        await this.#connect();
      }

      await sleep(this.timing.pollMs, undefined, { ref: false });
    }
  }

  /**
   * Waits a little for the first QR.
   *
   * @returns {Promise<void>}
   */
  async #waitForQr() {
    const deadline =
      Date.now() + Math.min(this.timing.pairWaitMs, WHATSAPP_QR_WAIT_MAX_MS);

    while (!this.#lastQr && Date.now() < deadline && !this.#connected()) {
      await sleep(this.timing.pollMs, undefined, { ref: false });
    }
  }
}
