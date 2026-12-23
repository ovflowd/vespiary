import { WHATSAPP_WRAPPERS_UNWRAPPED } from '../constants.mjs';

/** @import { proto } from '@whiskeysockets/baileys' */

const NON_DIGIT = /\D/g;

/**
 * The user part of a JID, without the device suffix.
 *
 * @param {string | null | undefined} jid - A JID such as
 * `15555550100:3@s.whatsapp.net`
 * @returns {string} `15555550100`, or an empty string
 */
export const userOf = jid => (jid ?? '').split('@')[0]?.split(':')[0] ?? '';

/**
 * Whether a JID is a phone number (as opposed to a LID or a group).
 *
 * @param {string | null | undefined} jid - The JID
 * @returns {boolean} True for `…@s.whatsapp.net`
 */
export const isPhoneJid = jid =>
  typeof jid === 'string' && jid.endsWith('@s.whatsapp.net');

/**
 * Whether a JID is a LID, WhatsApp's own id of an account.
 *
 * @param {string | null | undefined} jid - The JID
 * @returns {boolean} True for `…@lid`
 */
export const isLidJid = jid => typeof jid === 'string' && jid.endsWith('@lid');

/**
 * The LID that a JID names, without a device suffix.
 *
 * @param {string | null | undefined} jid - The JID
 * @returns {string} Such as `98765432101234@lid`, or an empty string
 */
export const lidOf = jid => (isLidJid(jid) ? `${userOf(jid)}@lid` : '');

/**
 * Whether a chat JID is a private chat.
 *
 * @param {string} jid - The chat JID
 * @returns {boolean} True for a phone number or LID chat
 */
export const isDmJid = jid => isPhoneJid(jid) || isLidJid(jid);

/**
 * Only the digits of a phone number.
 *
 * @param {string} value - A phone number in any format
 * @returns {string} Its digits
 */
export const digits = value => value.replaceAll(NON_DIGIT, '');

/**
 * The address of a person's identity. The digits of a LID look like a phone
 * number, but it would be somebody else's.
 *
 * @param {string} id - A phone number in any format, or a LID
 * @returns {string} The JID to write to
 */
export const jidOf = id => (isLidJid(id) ? id : `${digits(id)}@s.whatsapp.net`);

/**
 * The content inside ephemeral, view-once and captioned-document wrappers.
 *
 * @param {proto.IMessage | null | undefined} message - The message content
 * @returns {proto.IMessage | null | undefined} The innermost content
 */
export const unwrap = message => {
  let current = message;

  for (let depth = 0; depth < WHATSAPP_WRAPPERS_UNWRAPPED && current; depth++) {
    const inner =
      current.ephemeralMessage?.message ??
      current.viewOnceMessage?.message ??
      current.viewOnceMessageV2?.message ??
      current.documentWithCaptionMessage?.message;

    if (!inner) {
      break;
    }

    current = inner;
  }

  return current;
};

/**
 * The text of a message, or the caption of its media.
 *
 * @param {proto.IMessage | null | undefined} message - The message content
 * @returns {string} The text, possibly empty
 */
export const textOf = message =>
  String(
    message?.conversation ??
      message?.extendedTextMessage?.text ??
      message?.imageMessage?.caption ??
      message?.videoMessage?.caption ??
      message?.documentMessage?.caption ??
      ''
  );

/**
 * The context (quote, mentions) of a message, whichever kind it is.
 *
 * @param {proto.IMessage} body - The unwrapped content
 * @returns {proto.IContextInfo | null} The context, or null
 */
export const contextOf = body =>
  body.extendedTextMessage?.contextInfo ??
  body.imageMessage?.contextInfo ??
  body.videoMessage?.contextInfo ??
  body.audioMessage?.contextInfo ??
  body.documentMessage?.contextInfo ??
  null;

/**
 * The status code Baileys attached to a disconnect.
 *
 * @param {unknown} error - The disconnect error
 * @returns {number | null} The code, or null
 */
export const statusCodeOf = error =>
  Number(
    /** @type {{ output?: { statusCode?: unknown } }} */ (error)?.output
      ?.statusCode ?? 0
  ) || null;
