import { setTimeout as sleep } from "node:timers/promises";

import { forbidden, invalid, unavailable } from "../../core/errors.js";
import { createPlatformState } from "./base.js";
import { readLimited } from "./download.js";
import { useKvAuthState } from "./whatsapp-auth.js";

/** @import { Platform, PlatformOptions, PlatformAttachment, PlatformMessage, PairingInfo, MemberInfo } from '../model.js' */
/** @import { KvAuthState } from './whatsapp-auth.js' */
/** @import { ConnectionState, GroupParticipant, WAMessage, WASocket, proto } from '@whiskeysockets/baileys' */

/**
 * Lessons from the legacy bridge (2026-12): an unlinked connection lives about 160 s and takes its pairing code with
 * it; each new code cancels the previous one; a 515 right after linking is normal (restart); a 401 on a never-linked
 * socket is normal too and its half-written state must be wiped; after a real link a 401 means WhatsApp logged the
 * device out and reconnecting is pointless until someone pairs again.
 */
const DEFAULT_TIMING = Object.freeze({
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

/** Linked-device sessions present themselves as a desktop browser; this one is known to work (legacy bridge). */
const BROWSER = ["Ubuntu", "Chrome", "22.04.4"];
const INBOUND_REMEMBERED = 300;
/** Codes after which reconnecting cannot help (another client took over, or the account is banned/forbidden). */
const FATAL = { 440: "another WhatsApp Web client replaced this session", 403: "WhatsApp refused this account" };

/** @typedef {{ id: string, lid: string | null, phone: string, admin: boolean }} Participant */

/** @param {string | null | undefined} jid */
const userOf = (jid) => (jid ?? "").split("@")[0]?.split(":")[0] ?? "";
/** @param {string | null | undefined} jid */
const isPhoneJid = (jid) => typeof jid === "string" && jid.endsWith("@s.whatsapp.net");
/** @param {string} jid */
const isDmJid = (jid) => jid.endsWith("@s.whatsapp.net") || jid.endsWith("@lid");
/** @param {string} value */
const digits = (value) => value.replace(/\D/g, "");

/** @param {proto.IMessage | null | undefined} message */
function unwrap(message) {
  let current = message;
  for (let depth = 0; depth < 4 && current; depth++) {
    const inner =
      current.ephemeralMessage?.message ??
      current.viewOnceMessage?.message ??
      current.viewOnceMessageV2?.message ??
      current.documentWithCaptionMessage?.message;
    if (!inner) break;
    current = inner;
  }
  return current;
}

/** @param {proto.IMessage | null | undefined} message */
const textOf = (message) =>
  String(
    message?.conversation ??
      message?.extendedTextMessage?.text ??
      message?.imageMessage?.caption ??
      message?.videoMessage?.caption ??
      message?.documentMessage?.caption ??
      "",
  );

/** @param {unknown} error */
const statusCodeOf = (error) =>
  Number(/** @type {{ output?: { statusCode?: unknown } }} */ (error)?.output?.statusCode ?? 0) || null;

/**
 * WhatsApp as a linked device through Baileys (unofficial: the number can be banned; use one you can lose). The
 * session lives in the encrypted kv store; pairing is by QR (preferred) or phone-number code.
 * @param {PlatformOptions} options
 * @returns {Platform}
 */
export function createPlatform({ channel, kv, log, lib }) {
  const state = createPlatformState();
  const timing = { ...DEFAULT_TIMING, ...lib?.timing };
  const libLog = log.child({ component: "baileys" }, { level: log.levelVal > 40 ? log.level : "warn" });
  /** @type {any} */
  let baileys = lib ?? null;
  /** @type {KvAuthState | null} */
  let auth = null;
  /** @type {WASocket | null} */
  let sock = null;
  let generation = 0;
  let stopping = true;
  let attempt = 0;
  let socketStartedAt = 0;
  let pairUntil = 0;
  /** @type {string | null} */
  let lastQr = null;
  /** @type {string | null} */
  let pairingCode = null;
  /** @type {string | null} */
  let wantCodeFor = null;
  /** @type {NodeJS.Timeout | null} */
  let reconnectTimer = null;
  /** @type {Map<string, { key: any, message: any }>} */
  const inbound = new Map();
  /** Inbound events are handled one at a time: resolving a LID sender may wait for group metadata. */
  let received = Promise.resolve();
  /** @type {{ at: number, list: Participant[] }} */
  let members = { at: 0, list: [] };

  const loadLib = async () => {
    if (baileys) return baileys;
    const module = await import("@whiskeysockets/baileys");
    baileys = { ...module, makeWASocket: module.makeWASocket ?? module.default };
    return baileys;
  };

  const me = () => ({ user: userOf(sock?.user?.id), lid: userOf(sock?.user?.lid) });

  /**
   * Phone numbers for LIDs from Baileys' own LID-to-phone store (filled from what WhatsApp sends).
   * @param {string[]} lids
   * @returns {Promise<Map<string, string>>}  lid → phone digits
   */
  const phonesForLids = async (lids) => {
    const store = sock?.signalRepository?.lidMapping;
    if (!store || lids.length === 0) return new Map();
    const pairs = await store.getPNsForLIDs(lids).catch((/** @type {unknown} */ error) => {
      log.debug({ err: error }, "whatsapp LID lookup failed");
      return null;
    });
    return new Map(
      (pairs ?? [])
        .filter((/** @type {{ lid: string, pn: string }} */ pair) => isPhoneJid(pair.pn))
        .map((/** @type {{ lid: string, pn: string }} */ pair) => [pair.lid, userOf(pair.pn)]),
    );
  };

  const groupMembers = async () => {
    if (!sock || !channel.group) return members.list;
    if (Date.now() - members.at < timing.memberCacheMs && members.list.length > 0) return members.list;
    const metadata = await sock.groupMetadata(channel.group);
    const self = me();
    /** @type {Participant[]} */
    const list = (metadata.participants ?? []).map((/** @type {GroupParticipant} */ participant) => ({
      id: String(participant.id),
      lid: participant.lid ?? (String(participant.id).endsWith("@lid") ? participant.id : null),
      phone: userOf(participant.phoneNumber ?? (isPhoneJid(participant.id) ? participant.id : "")),
      admin: Boolean(participant.admin),
    }));
    const unresolved = list.flatMap((participant) => (participant.phone || !participant.lid ? [] : [participant.lid]));
    const resolved = await phonesForLids(unresolved);
    members = {
      at: Date.now(),
      list: list
        .map((participant) => ({
          ...participant,
          phone: participant.phone || resolved.get(participant.lid ?? "") || "",
        }))
        .filter((participant) => participant.phone !== self.user && userOf(participant.id) !== self.lid),
    };
    return members.list;
  };

  /**
   * The phone number behind a sender JID: LIDs are resolved through the group's participant list, then Baileys' LID
   * store. Empty when nothing knows it: a LID is not a phone number and must never pass for one.
   * @param {(string | null | undefined)[]} candidates
   */
  const phoneOf = async (candidates) => {
    for (const jid of candidates) if (isPhoneJid(jid)) return userOf(jid);
    const list = await groupMembers().catch(() => []);
    for (const jid of candidates) {
      if (!jid) continue;
      const hit = list.find((participant) => participant.id === jid || participant.lid === jid);
      if (hit?.phone) return hit.phone;
    }
    const lids = candidates.filter((jid) => typeof jid === "string" && jid.endsWith("@lid"));
    const resolved = await phonesForLids(/** @type {string[]} */ (lids));
    return [...resolved.values()][0] ?? "";
  };

  /** @param {string} id @param {{ key: any, message: any }} value */
  const rememberInbound = (id, value) => {
    inbound.set(id, value);
    if (inbound.size > INBOUND_REMEMBERED) inbound.delete(/** @type {string} */ (inbound.keys().next().value));
  };

  /**
   * @param {WAMessage} msg
   * @param {{ mimetype?: string | null, fileLength?: number | Long | null, fileName?: string | null }} media
   * @param {PlatformAttachment['kind']} kind
   */
  const attachment = (msg, media, kind) =>
    /** @type {PlatformAttachment} */ ({
      kind,
      mime: media.mimetype ?? null,
      size: media.fileLength === undefined || media.fileLength === null ? null : Number(media.fileLength),
      name: media.fileName ?? null,
      async download(maxBytes) {
        const stream = await baileys.downloadMediaMessage(
          msg,
          "stream",
          {},
          { logger: libLog, reuploadRequest: sock?.updateMediaMessage },
        );
        return readLimited(stream, maxBytes);
      },
    });

  /** @param {WAMessage} msg @param {proto.IMessage | null | undefined} body */
  const attachmentsOf = (msg, body) => {
    /** @type {PlatformAttachment[]} */
    const out = [];
    if (body?.imageMessage) out.push(attachment(msg, body.imageMessage, "image"));
    if (body?.videoMessage) out.push(attachment(msg, body.videoMessage, "video"));
    if (body?.audioMessage) out.push(attachment(msg, body.audioMessage, body.audioMessage.ptt ? "voice" : "audio"));
    if (body?.documentMessage) out.push(attachment(msg, body.documentMessage, "file"));
    return out;
  };

  /** @param {WAMessage} msg */
  const onInbound = async (msg) => {
    const key = msg.key ?? {};
    const remote = String(key.remoteJid ?? "");
    if (key.fromMe || !remote) return;
    const isDm = isDmJid(remote);
    if (!isDm && remote !== channel.group) return;
    const senderPhone = await phoneOf(isDm ? [key.remoteJidAlt, remote] : [key.participantAlt, key.participant]);
    if (!senderPhone) {
      log.info({ chat: isDm ? "dm" : "group" }, "whatsapp sender without a known phone number ignored");
      return;
    }
    const sender = { platformId: senderPhone, displayName: msg.pushName ?? null };
    const reaction = msg.message?.reactionMessage;
    if (reaction) {
      if (!reaction.text || !reaction.key?.id) return;
      state.emit("reaction", {
        chatKind: isDm ? "dm" : "group",
        chatId: remote,
        messageId: String(reaction.key.id),
        sender,
        emoji: String(reaction.text),
        at: Date.now(),
      });
      return;
    }
    const body = unwrap(msg.message);
    if (!body) return;
    const context =
      body.extendedTextMessage?.contextInfo ??
      body.imageMessage?.contextInfo ??
      body.videoMessage?.contextInfo ??
      body.audioMessage?.contextInfo ??
      body.documentMessage?.contextInfo ??
      null;
    const self = me();
    /** @param {string} jid */
    const isSelf = (jid) => {
      const user = userOf(jid);
      return Boolean(user) && (user === self.user || user === self.lid);
    };
    const mentionsBot = (context?.mentionedJid ?? []).some(isSelf);
    const own = [self.user, self.lid].filter(Boolean).join("|");
    const raw = textOf(body).trim();
    const text = mentionsBot && own ? raw.replace(new RegExp(`^@(?:${own})\\b[\\s,:]*`), "") : raw;
    const quotedId = context?.stanzaId ? String(context.stanzaId) : null;
    if (key.id) rememberInbound(String(key.id), { key, message: msg.message });
    /** @type {PlatformMessage} */
    const payload = {
      chatKind: isDm ? "dm" : "group",
      chatId: remote,
      messageId: String(key.id ?? `${Date.now()}`),
      sender,
      text,
      attachments: attachmentsOf(msg, body),
      quoted:
        context && quotedId
          ? {
              messageId: quotedId,
              text: textOf(unwrap(context.quotedMessage)),
              fromBot: state.isSent(quotedId) || isSelf(context.participant ?? ""),
            }
          : null,
      mentionsBot,
      at: Number(msg.messageTimestamp ?? 0) * 1000 || Date.now(),
    };
    state.emit("message", payload);
  };

  const clearReconnect = () => {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
  };

  /** @param {number} delayMs */
  const scheduleConnect = (delayMs) => {
    clearReconnect();
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect().catch((error) => {
        log.warn({ err: error }, "whatsapp reconnect failed");
        state.setStatus("error", String(error));
      });
    }, delayMs);
    reconnectTimer.unref?.();
  };

  const pairingOpen = () => Date.now() < pairUntil;

  /** @param {Partial<ConnectionState>} update @param {number} gen */
  const onConnectionUpdate = async (update, gen) => {
    if (gen !== generation || !auth) return;
    if (update.qr && !auth.isLinked()) {
      lastQr = update.qr;
      if (!pairingOpen()) {
        state.setStatus("needs_pairing", "pair from the dashboard or with `vespiary messaging pair`");
        await sock?.end(undefined);
        return;
      }
      state.setStatus("needs_pairing", "scan the QR code with WhatsApp > Linked devices");
    }
    if (update.connection === "open") {
      attempt = 0;
      lastQr = null;
      pairingCode = null;
      wantCodeFor = null;
      pairUntil = 0;
      state.setAccount(userOf(sock?.user?.id) || null);
      state.setStatus("connected");
      await auth.markLinked();
      return;
    }
    if (update.connection !== "close") return;
    const code = statusCodeOf(update.lastDisconnect?.error);
    sock = null;
    pairingCode = null;
    if (stopping) return;
    const { DisconnectReason } = baileys;
    const linked = auth.isLinked();
    log.info({ code, linked }, "whatsapp connection closed");
    if (code === DisconnectReason.loggedOut && linked) {
      await resetAuth();
      state.setStatus("needs_pairing", "logged out by WhatsApp; pair again");
      return;
    }
    const fatal = code === null ? undefined : FATAL[/** @type {keyof typeof FATAL} */ (code)];
    if (fatal) {
      state.setStatus("error", fatal);
      return;
    }
    if (code === DisconnectReason.restartRequired) {
      scheduleConnect(timing.restartDelayMs);
      return;
    }
    if (!linked) {
      await resetAuth();
      if (pairingOpen()) {
        state.setStatus("needs_pairing", "waiting for a new QR code");
        scheduleConnect(timing.unlinkedRetryMs);
      } else {
        lastQr = null;
        state.setStatus("needs_pairing", "pair from the dashboard or with `vespiary messaging pair`");
      }
      return;
    }
    attempt += 1;
    const delay = Math.min(timing.backoffMaxMs, timing.backoffBaseMs * 2 ** Math.min(attempt - 1, 6));
    state.setStatus(
      "connecting",
      `connection lost (code ${code ?? "unknown"}), retrying in ${Math.round(delay / 1000)} s`,
    );
    scheduleConnect(delay);
  };

  const resetAuth = async () => {
    await auth?.wipe();
    auth = await useKvAuthState(kv, baileys);
    members = { at: 0, list: [] };
  };

  const waVersion = async () => {
    if (!baileys.fetchLatestBaileysVersion) return undefined;
    /** @type {NodeJS.Timeout | undefined} */
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(undefined), timing.versionTimeoutMs);
    });
    try {
      const latest = await Promise.race([baileys.fetchLatestBaileysVersion().catch(() => undefined), timeout]);
      return /** @type {{ version?: number[] } | undefined} */ (latest)?.version;
    } finally {
      clearTimeout(timer);
    }
  };

  const connect = async () => {
    if (stopping || sock) return;
    if (!auth) auth = await useKvAuthState(kv, baileys);
    state.setStatus("connecting", auth.isLinked() ? null : "preparing a QR code");
    const version = await waVersion();
    if (stopping || sock) return;
    const gen = ++generation;
    const current = auth;
    const keys = baileys.makeCacheableSignalKeyStore
      ? baileys.makeCacheableSignalKeyStore(current.state.keys, libLog)
      : current.state.keys;
    /** @type {WASocket} */
    const socket = baileys.makeWASocket({
      ...(version ? { version } : {}),
      auth: { creds: current.state.creds, keys },
      logger: libLog,
      browser: BROWSER,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      getMessage: async () => undefined,
    });
    sock = socket;
    socketStartedAt = Date.now();
    lastQr = null;
    socket.ev.on("creds.update", () => {
      current
        .saveCreds()
        .catch((/** @type {unknown} */ error) => log.error({ err: error }, "whatsapp creds not saved"));
    });
    socket.ev.on("connection.update", (update) => {
      onConnectionUpdate(update, gen).catch((error) => log.warn({ err: error }, "whatsapp connection update failed"));
    });
    socket.ev.on("messages.upsert", (upsert) => {
      if (gen !== generation || upsert.type !== "notify") return;
      for (const msg of upsert.messages ?? []) {
        received = received
          .then(() => onInbound(msg))
          .catch((error) => log.warn({ err: error }, "whatsapp inbound failed"));
      }
    });
  };

  const openSocket = () => {
    if (!sock || state.status().status !== "connected") throw unavailable("WhatsApp is not connected");
    return sock;
  };

  /** @returns {PairingInfo} */
  const pairingInfo = () => {
    const status = state.status().status;
    const left = Math.max(0, Math.round((timing.socketLifeMs - (Date.now() - socketStartedAt)) / 1000));
    return {
      status,
      qr: status === "connected" ? null : lastQr,
      code: status === "connected" ? null : pairingCode,
      expiresInSec: status === "connected" || (!lastQr && !pairingCode) ? null : left,
    };
  };

  /**
   * A phone-number code is valid for the whole life of one unlinked connection, so ask once per connection and
   * only when enough of it is left to type the code.
   * @param {string} phone
   */
  const requestCode = async (phone) => {
    const deadline = Date.now() + timing.pairWaitMs;
    for (;;) {
      if (Date.now() >= deadline || stopping || state.status().status === "connected") return;
      const left = timing.socketLifeMs - (Date.now() - socketStartedAt);
      if (pairingCode && wantCodeFor === phone) return;
      if (sock && lastQr && left > timing.codeMinLeftMs) {
        pairingCode = await sock.requestPairingCode(phone);
        wantCodeFor = phone;
        state.setStatus(
          "needs_pairing",
          "enter the pairing code in WhatsApp > Linked devices > Link with phone number",
        );
        return;
      }
      if (!sock && !reconnectTimer) await connect();
      await sleep(timing.pollMs, undefined, { ref: false });
    }
  };

  return {
    platform: "whatsapp",
    capabilities: { reactions: true, pairing: true, members: true },
    on: state.on,
    status: state.status,

    async start() {
      stopping = false;
      await loadLib();
      auth = await useKvAuthState(kv, baileys);
      if (!auth.isLinked()) pairUntil = Date.now() + timing.pairWindowMs;
      await connect();
    },

    async stop() {
      stopping = true;
      clearReconnect();
      const current = sock;
      sock = null;
      generation += 1;
      if (current) await current.end(undefined);
      state.setStatus("stopped");
    },

    async pairing(options = {}) {
      if (stopping) throw unavailable("whatsapp channel is not running");
      if (auth?.isLinked() && state.status().status === "connected") return pairingInfo();
      pairUntil = Date.now() + timing.pairWindowMs;
      if (!sock) {
        clearReconnect();
        await connect();
      }
      const phone = digits(String(options.phone ?? channel.options?.phone ?? ""));
      if (phone) {
        await requestCode(phone);
      } else {
        const deadline = Date.now() + Math.min(timing.pairWaitMs, 15_000);
        for (;;) {
          if (lastQr || Date.now() >= deadline || state.status().status === "connected") break;
          await sleep(timing.pollMs, undefined, { ref: false });
        }
      }
      return pairingInfo();
    },

    pairingState: pairingInfo,

    async logout() {
      const current = sock;
      if (current) {
        try {
          await current.logout();
        } catch (error) {
          log.debug({ err: error }, "whatsapp logout request failed");
        }
      }
      sock = null;
      generation += 1;
      clearReconnect();
      await resetAuth();
      lastQr = null;
      state.setStatus("needs_pairing", "logged out; pair again");
    },

    async sendGroup({ text, mentions = [], replyTo = null }) {
      const socket = openSocket();
      if (!channel.group) throw invalid(`channel ${channel.id} has no group`);
      const numbers = mentions.map((mention) => digits(mention.platformId)).filter(Boolean);
      const body = numbers.length ? `${text}\n${numbers.map((number) => `@${number}`).join(" ")}` : text;
      const quoted = replyTo ? inbound.get(replyTo) : undefined;
      const sent = await socket.sendMessage(
        channel.group,
        numbers.length ? { text: body, mentions: numbers.map((number) => `${number}@s.whatsapp.net`) } : { text: body },
        quoted ? { quoted } : undefined,
      );
      const messageId = String(sent?.key?.id ?? "");
      if (messageId) state.remember(messageId);
      return { messageId };
    },

    async sendDm({ to, text, chatId = null }) {
      const socket = openSocket();
      const phone = digits(to);
      if (channel.group) {
        const list = await groupMembers();
        if (!list.some((participant) => participant.phone === phone)) {
          throw forbidden("private messages only go to members of the channel's group");
        }
      }
      const jid = chatId && isDmJid(chatId) ? chatId : `${phone}@s.whatsapp.net`;
      const sent = await socket.sendMessage(jid, { text });
      const messageId = String(sent?.key?.id ?? "");
      if (messageId) state.remember(messageId);
      return { messageId };
    },

    async react({ chatId, messageId, emoji }) {
      if (!sock || state.status().status !== "connected") return false;
      const known = inbound.get(messageId);
      const key = known?.key ?? { remoteJid: chatId, id: messageId, fromMe: false };
      try {
        await sock.sendMessage(chatId, { react: { text: emoji, key } });
        return true;
      } catch (error) {
        log.debug({ err: error }, "whatsapp reaction failed");
        return false;
      }
    },

    async listGroups() {
      const socket = openSocket();
      const groups = await socket.groupFetchAllParticipating();
      return Object.values(groups)
        .map((group) => ({
          id: String(group.id),
          name: String(group.subject ?? group.id),
          size: Array.isArray(group.participants) ? group.participants.length : null,
        }))
        .toSorted((a, b) => a.name.localeCompare(b.name));
    },

    async listMembers() {
      openSocket();
      members = { at: 0, list: [] };
      const list = await groupMembers();
      return list
        .filter((participant) => participant.phone)
        .map(
          (participant) =>
            /** @type {MemberInfo} */ ({
              platformId: participant.phone,
              displayName: null,
              admin: participant.admin,
            }),
        );
    },
  };
}
