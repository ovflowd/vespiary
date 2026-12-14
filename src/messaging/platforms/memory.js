import { forbidden, unavailable } from "../../core/errors.js";
import { createPlatformState } from "./base.js";
import { tooLarge } from "./download.js";

/** @import { Platform, PlatformOptions, PlatformMessage, PlatformReaction, Mention } from '../model.js' */

/**
 * @typedef {{ type: 'group', text: string, mentions: Mention[], replyTo: string | null, messageId: string }
 *   | { type: 'dm', to: string, chatId: string | null, text: string, messageId: string }
 *   | { type: 'react', chatId: string, messageId: string, emoji: string }} SentItem
 */

/**
 * In-process platform for tests and local experiments: it records what is sent and lets a test inject messages and
 * reactions. `channel.options` may set `reactions: false`, `members: [...]`, `groups: [...]`, `refuseDm: [...]`.
 * @param {PlatformOptions} options
 */
export function createPlatform({ channel }) {
  const state = createPlatformState();
  const opts = /** @type {Record<string, any>} */ (channel.options ?? {});
  let counter = 0;
  /** @type {SentItem[]} */
  const sent = [];
  /** @type {Set<string>} */
  const refuseDm = new Set(opts.refuseDm ?? []);
  let failSends = 0;
  let pairingQr = /** @type {string | null} */ (null);

  const nextId = () => `m${++counter}`;
  const assertUp = () => {
    if (failSends > 0) {
      failSends -= 1;
      throw unavailable("memory channel is down");
    }
    if (state.status().status !== "connected") throw unavailable("memory channel is not connected");
  };

  /** @type {Platform & { memory: ReturnType<typeof helpers> }} */
  const platform = {
    platform: "memory",
    capabilities: { reactions: opts.reactions !== false, pairing: true, members: true },
    on: state.on,
    status: state.status,

    async start() {
      state.setAccount("memory-bot");
      state.setStatus(opts.needsPairing ? "needs_pairing" : "connected");
    },

    async stop() {
      state.setStatus("stopped");
    },

    async sendGroup({ text, mentions = [], replyTo = null }) {
      assertUp();
      const messageId = nextId();
      sent.push({ type: "group", text, mentions, replyTo, messageId });
      state.remember(messageId);
      return { messageId };
    },

    async sendDm({ to, text, chatId = null }) {
      assertUp();
      if (refuseDm.has(to)) throw forbidden(`${to} cannot be reached privately`);
      const messageId = nextId();
      sent.push({ type: "dm", to, chatId, text, messageId });
      state.remember(messageId);
      return { messageId };
    },

    async react({ chatId, messageId, emoji }) {
      if (opts.reactions === false || state.status().status !== "connected") return false;
      sent.push({ type: "react", chatId, messageId, emoji });
      return true;
    },

    async listGroups() {
      return opts.groups ?? [{ id: channel.group ?? "group-1", name: "Memory group", size: 2 }];
    },

    async listMembers() {
      return opts.members ?? [];
    },

    async pairing() {
      if (state.status().status === "connected") {
        return { status: "connected", qr: null, code: null, expiresInSec: null };
      }
      pairingQr = `memory-qr-${nextId()}`;
      state.setStatus("needs_pairing", "scan the QR code");
      return { status: "needs_pairing", qr: pairingQr, code: null, expiresInSec: 60 };
    },

    pairingState() {
      const status = state.status().status;
      return { status, qr: status === "connected" ? null : pairingQr, code: null, expiresInSec: pairingQr ? 60 : null };
    },

    async logout() {
      state.setStatus("needs_pairing", "logged out");
    },

    memory: helpers(),
  };

  function helpers() {
    return {
      sent,
      /** @param {string} to */
      refuseDm: (to) => refuseDm.add(to),
      /** @param {number} count  the next `count` sends fail as if the network were down */
      failSends(count = 1) {
        failSends = count;
      },
      /** @param {import('../model.js').ChannelStatus} status @param {string | null} [detail] */
      setStatus: (status, detail = null) => state.setStatus(status, detail),
      /** Marks pairing as done. */
      completePairing() {
        pairingQr = null;
        state.setStatus("connected");
      },
      get qr() {
        return pairingQr;
      },
      /**
       * @param {Partial<PlatformMessage> & { text?: string, from: string, name?: string,
       *   files?: { kind?: import('../model.js').AttachmentKind, mime?: string | null, name?: string | null,
       *   data: Buffer, size?: number | null }[] }} message
       */
      receive(message) {
        const { from, name, files = [], ...rest } = message;
        /** @type {PlatformMessage} */
        const payload = {
          chatKind: "group",
          chatId: channel.group ?? "group-1",
          messageId: `in${++counter}`,
          sender: { platformId: from, displayName: name ?? null },
          text: "",
          quoted: null,
          mentionsBot: false,
          at: Date.now(),
          ...rest,
          attachments: files.map((file) => ({
            kind: file.kind ?? "file",
            mime: file.mime ?? null,
            size: file.size === undefined ? file.data.length : file.size,
            name: file.name ?? null,
            /** @param {number} maxBytes */
            download: async (maxBytes) => {
              if (file.data.length > maxBytes) throw tooLarge(maxBytes);
              return file.data;
            },
          })),
        };
        state.emit("message", payload);
        return payload;
      },
      /** @param {Partial<PlatformReaction> & { from: string, messageId: string, emoji: string }} reaction */
      reactTo(reaction) {
        const { from, ...rest } = reaction;
        /** @type {PlatformReaction} */
        const payload = {
          chatKind: "group",
          chatId: channel.group ?? "group-1",
          sender: { platformId: from, displayName: null },
          at: Date.now(),
          ...rest,
        };
        state.emit("reaction", payload);
        return payload;
      },
    };
  }

  return platform;
}

/** @typedef {ReturnType<typeof createPlatform>} MemoryPlatform */
