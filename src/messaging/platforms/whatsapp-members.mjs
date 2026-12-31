import { unavailable } from '#core/errors.mjs';

import { isLidJid, isPhoneJid, jidOf, lidOf, userOf } from './whatsapp-jid.mjs';

/** @import { GroupParticipant, WASocket } from '@whiskeysockets/baileys' */
/** @import { WhatsAppNumbers } from './whatsapp-numbers.mjs' */

/** @typedef {{ id: string, lid: string | null, phone: string, admin: boolean }} Participant */

/**
 * @typedef {object} DirectoryDeps
 * @property {() => WASocket | null} socket - The current socket
 * @property {string | null} group - The channel's group
 * @property {number} cacheMs - How long the participant list is reused
 * @property {Pick<WhatsAppNumbers, 'phoneOf' | 'currentAccounts'>} numbers -
 * Cached sender names and current account evidence for private delivery
 */

/**
 * Invalidate membership when the server reports a change to the group.
 * @param {WASocket} socket - Current connection
 * @param {(id:string)=>void} changed - Callback for a changed group
 */
export const watchGroupChanges = (socket, changed) => {
  socket.ev.on('group-participants.update', ({ id }) => changed(id));
  socket.ev.on('groups.update', groups => {
    for (const { id } of groups) {
      if (id) {
        changed(id);
      }
    }
  });
  socket.ev.on('groups.upsert', groups => {
    for (const { id } of groups) {
      changed(id);
    }
  });
};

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
    lid: lidOf(id) || lidOf(participant.lid) || null,
    phone: userOf(
      participant.phoneNumber ??
        (isPhoneJid(participant.id) ? participant.id : '')
    ),
    admin: Boolean(participant.admin),
  };
};

/**
 * The group's participants, and who an address belongs to. Only WhatsApp's
 * servers say that: by the address a message came from and by their answer for
 * the numbers in People. Nothing else counts.
 */
export class WhatsAppDirectory {
  #deps;
  #revision = 0;
  /** @type {{ at: number, list: Participant[] }} */
  #members = { at: 0, list: [] };

  /**
   * Creates an empty directory.
   *
   * @param {DirectoryDeps} deps - Socket, group, cache time and numbers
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
    this.#revision += 1;
  }

  /**
   * Identify the current generation of membership evidence.
   * @returns {number} Revision that changes when membership is invalidated
   */
  get revision() {
    return this.#revision;
  }

  /**
   * The group's participants without the bot, cached for a while.
   *
   * @param {boolean} [fresh] - Whether to bypass the cached list
   * @returns {Promise<Participant[]>} The participants
   */
  async members(fresh = false) {
    const { group, cacheMs } = this.#deps;
    const socket = this.#deps.socket();

    if (!group) {
      return [];
    }
    if (!socket) {
      throw unavailable('WhatsApp is disconnected');
    }

    if (
      !fresh &&
      Date.now() - this.#members.at < cacheMs &&
      this.#members.list.length > 0
    ) {
      return this.#members.list;
    }

    const revision = this.#revision;
    const metadata = await socket.groupMetadata(group);
    if (revision !== this.#revision || socket !== this.#deps.socket()) {
      throw unavailable('WhatsApp group membership changed during the check');
    }
    if (!Array.isArray(metadata.participants)) {
      throw unavailable('WhatsApp did not return the group roster');
    }
    const self = selfOf(socket);

    this.#members = {
      at: Date.now(),
      list: metadata.participants
        .map(participantOf)
        .filter(
          participant =>
            participant.phone !== self.user &&
            userOf(participant.id) !== self.lid
        ),
    };

    return this.#members.list;
  }

  /**
   * Who an address belongs to: the phone number in it, or the number in People
   * that WhatsApp has for its LID, else the LID itself, which only names a
   * person who linked it.
   *
   * @param {string | null | undefined} jid - The address
   * @returns {string} Phone digits, a LID, or an empty string for neither
   */
  identify(jid) {
    const lid = lidOf(jid);

    if (lid) {
      return this.#deps.numbers.phoneOf(lid) || lid;
    }

    return isPhoneJid(jid) ? userOf(jid) : '';
  }

  /**
   * Whether an identity is a member of the group.
   *
   * @param {string} id - Phone digits or a LID
   * @param {boolean} [fresh] - Whether current membership is required
   * @returns {Promise<boolean>} True for a member
   */
  async isMember(id, fresh) {
    const { numbers } = this.#deps;
    const revision = this.#revision;
    const list = await this.members(fresh);
    this.#requireRevision(revision);
    if (list.some(({ lid, phone }) => lid === id || phone === id)) {
      return true;
    }

    const byLid = isLidJid(id);
    const candidates = byLid
      ? list.flatMap(({ lid, phone }) => (!lid && phone ? [phone] : []))
      : list.flatMap(({ lid, phone }) => (lid && !phone ? [lid] : []));
    if (!candidates.length) {
      return false;
    }
    const { accounts, complete } = await numbers.currentAccounts(
      byLid ? candidates : [id]
    );
    this.#requireRevision(revision);
    const matched = byLid
      ? accounts.has(id)
      : candidates.some(lid => accounts.get(lid) === id);
    if (!matched && !complete) {
      throw unavailable(
        'WhatsApp returned incomplete or ambiguous account evidence'
      );
    }
    return matched;
  }

  /**
   * Retry a membership check when its evidence was invalidated in flight.
   * @param {number} revision - Generation at the start of the check
   */
  #requireRevision(revision) {
    if (revision !== this.#revision) {
      throw unavailable('WhatsApp group membership changed during the check');
    }
  }

  /**
   * Where to write to an identity privately: the chat a message came from when
   * it is theirs, else their own address.
   *
   * @param {string} id - Phone digits or a LID
   * @param {string | null} chatId - The chat a message came from, if any
   * @returns {string} The JID
   */
  addressOf(id, chatId) {
    const theirs =
      chatId && (this.identify(chatId) === id || lidOf(chatId) === id);

    return theirs ? chatId : jidOf(id);
  }
}
