import { isLidJid, isPhoneJid, jidOf, lidOf, userOf } from './whatsapp-jid.mjs';

/** @import { GroupParticipant, WASocket } from '@whiskeysockets/baileys' */
/** @import { WhatsAppNumbers } from './whatsapp-numbers.mjs' */

/** @typedef {{ id: string, lid: string | null, phone: string, admin: boolean }} Participant */

/**
 * @typedef {object} DirectoryDeps
 * @property {() => WASocket | null} socket - The current socket
 * @property {string | null} group - The channel's group
 * @property {number} cacheMs - How long the participant list is reused
 * @property {Pick<WhatsAppNumbers, 'phoneOf'>} numbers - The numbers in People
 * by LID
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
    lid: participant.lid ?? (isLidJid(id) ? id : null),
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

    this.#members = {
      at: Date.now(),
      list: (metadata.participants ?? [])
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
   * @returns {Promise<boolean>} True for a member
   */
  async isMember(id) {
    const { numbers } = this.#deps;
    const list = await this.members();

    return list.some(
      ({ lid, phone }) =>
        lid === id ||
        (phone || numbers.phoneOf(lid ?? '')) === id ||
        (!lid && phone && phone === numbers.phoneOf(id))
    );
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
