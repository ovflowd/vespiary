import { isPhoneJid, userOf } from './whatsapp-jid.mjs';

/** @import { GroupParticipant, WASocket } from '@whiskeysockets/baileys' */
/** @import { Logger } from 'pino' */

/** @typedef {{ id: string, lid: string | null, phone: string, admin: boolean }} Participant */

/**
 * @typedef {object} DirectoryDeps
 * @property {() => WASocket | null} socket - The current socket
 * @property {string | null} group - The channel's group
 * @property {number} cacheMs - How long the participant list is reused
 * @property {Logger} log - Logger
 */

/**
 * The bot's own phone number and LID.
 *
 * @param {WASocket | null} socket - The socket
 * @returns {{ user: string, lid: string }} Its user parts
 */
export const selfOf = socket => ({
  user: userOf(socket?.user?.id),
  lid: userOf(socket?.user?.lid),
});

/**
 * A participant as Baileys lists it.
 *
 * @param {GroupParticipant} participant - The participant
 * @returns {Participant} Its ids, phone (when known) and admin flag
 */
const participantOf = participant => {
  const id = String(participant.id);

  return {
    id,
    lid: participant.lid ?? (id.endsWith('@lid') ? id : null),
    phone: userOf(
      participant.phoneNumber ??
        (isPhoneJid(participant.id) ? participant.id : '')
    ),
    admin: Boolean(participant.admin),
  };
};

/**
 * The group's participants and the phone numbers behind WhatsApp's LIDs. A LID
 * is not a phone number and must never pass for one: unresolved senders get an
 * empty phone.
 */
export class WhatsAppDirectory {
  #deps;
  /** @type {{ at: number, list: Participant[] }} */
  #members = { at: 0, list: [] };

  /**
   * Creates an empty directory.
   *
   * @param {DirectoryDeps} deps - Socket, group, cache time and logger
   */
  constructor(deps) {
    this.#deps = deps;
  }

  /**
   * Forgets the cached participant list.
   *
   * @returns {void}
   */
  reset() {
    this.#members = { at: 0, list: [] };
  }

  /**
   * The group's participants without the bot, cached for a while.
   *
   * @returns {Promise<Participant[]>} The participants
   */
  async members() {
    const { group, cacheMs } = this.#deps;
    const socket = this.#deps.socket();

    if (!socket || !group) {
      return this.#members.list;
    }

    if (
      Date.now() - this.#members.at < cacheMs &&
      this.#members.list.length > 0
    ) {
      return this.#members.list;
    }

    const metadata = await socket.groupMetadata(group);
    const self = selfOf(socket);
    const list = (metadata.participants ?? []).map(participantOf);
    const unresolved = list.flatMap(participant =>
      participant.phone || !participant.lid ? [] : [participant.lid]
    );
    const resolved = await this.#phonesForLids(unresolved);

    this.#members = {
      at: Date.now(),
      list: list
        .map(participant => ({
          ...participant,
          phone: participant.phone || resolved.get(participant.lid ?? '') || '',
        }))
        .filter(
          participant =>
            participant.phone !== self.user &&
            userOf(participant.id) !== self.lid
        ),
    };

    return this.#members.list;
  }

  /**
   * The phone number behind a sender: a phone JID as is, else LIDs resolved
   * through the group's participant list, then Baileys' LID store.
   *
   * @param {(string | null | undefined)[]} candidates - JIDs that may name the
   * sender
   * @returns {Promise<string>} Phone digits, or an empty string when nothing
   * knows them
   */
  async phoneOf(candidates) {
    const direct = candidates.find(isPhoneJid);

    if (direct) {
      return userOf(direct);
    }

    const list = await this.#membersOrNone();

    for (const jid of candidates) {
      const hit = jid
        ? list.find(
            participant => participant.id === jid || participant.lid === jid
          )
        : undefined;

      if (hit?.phone) {
        return hit.phone;
      }
    }

    const lids = /** @type {string[]} */ (
      candidates.filter(jid => typeof jid === 'string' && jid.endsWith('@lid'))
    );
    const resolved = await this.#phonesForLids(lids);

    return [...resolved.values()][0] ?? '';
  }

  /**
   * The participants, or none when the group cannot be read.
   *
   * @returns {Promise<Participant[]>} The participants
   */
  async #membersOrNone() {
    try {
      return await this.members();
    } catch {
      return [];
    }
  }

  /**
   * Phone numbers for LIDs from Baileys' own LID-to-phone store (filled from
   * what WhatsApp sends).
   *
   * @param {string[]} lids - LID JIDs
   * @returns {Promise<Map<string, string>>} LID to phone digits
   */
  async #phonesForLids(lids) {
    const store = this.#deps.socket()?.signalRepository?.lidMapping;

    if (!store || lids.length === 0) {
      return new Map();
    }

    /** @type {{ lid: string, pn: string }[] | null} */
    let pairs = null;

    try {
      pairs = await store.getPNsForLIDs(lids);
    } catch (error) {
      this.#deps.log.debug({ err: error }, 'whatsapp LID lookup failed');
    }

    return new Map(
      (pairs ?? [])
        .filter(pair => isPhoneJid(pair.pn))
        .map(pair => [pair.lid, userOf(pair.pn)])
    );
  }
}
