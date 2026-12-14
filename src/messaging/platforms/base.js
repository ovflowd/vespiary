import { EventEmitter } from "node:events";

/** @import { ChannelStatus, StatusInfo } from '../model.js' */

const REMEMBERED = 500;

/**
 * Status tracking, event fan-out and a memory of recently sent message ids, shared by every adapter.
 * @param {{ now?: () => number }} [options]
 */
export function createPlatformState(options = {}) {
  const now = options.now ?? Date.now;
  const emitter = new EventEmitter();
  /** @type {StatusInfo} */
  let info = { status: "stopped", detail: null, since: now(), account: null };
  /** Insertion-ordered, so the oldest id is dropped first. */
  /** @type {Set<string>} */
  const sent = new Set();

  return {
    /**
     * @param {'message' | 'reaction' | 'status'} event
     * @param {(payload: any) => void} listener
     */
    on(event, listener) {
      emitter.on(event, listener);
    },

    /**
     * @param {'message' | 'reaction'} event
     * @param {unknown} payload
     */
    emit(event, payload) {
      emitter.emit(event, payload);
    },

    /** @returns {StatusInfo} */
    status() {
      return { ...info };
    },

    /**
     * Records and announces a status change (repeats of the same status and detail are not announced).
     * @param {ChannelStatus} status
     * @param {string | null} [detail]
     */
    setStatus(status, detail = null) {
      if (info.status === status && info.detail === detail) return;
      info = { ...info, status, detail, since: now() };
      emitter.emit("status", { ...info });
    },

    /** @param {string | null} account */
    setAccount(account) {
      info = { ...info, account };
    },

    /** @param {string} messageId */
    remember(messageId) {
      sent.delete(messageId);
      sent.add(messageId);
      if (sent.size > REMEMBERED) sent.delete(/** @type {string} */ (sent.values().next().value));
    },

    /** @param {string} messageId */
    isSent(messageId) {
      return sent.has(messageId);
    },
  };
}

/** @typedef {ReturnType<typeof createPlatformState>} PlatformState */
