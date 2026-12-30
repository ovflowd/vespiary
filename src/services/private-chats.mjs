import { PLATFORMS } from '#config/constants.mjs';
import { newShortCode } from '#core/ids.mjs';

import { LINK_CODE_LENGTH, LINK_CODE_TTL_MS } from './constants.mjs';
import { getValue, setValue } from './kv.mjs';

/** @import { Person, Identities, Platform, ServiceDeps } from './types.d.ts' */

/**
 * Forget private confirmations when an identity is removed, even if an
 * administrator later adds the same id again.
 * @param {ServiceDeps} deps - Current transaction
 * @param {Person} person - Previous identities
 * @param {Identities} next - Replacement identities
 */
export const forgetRemoved = async (deps, person, next) => {
  for (const platform of PLATFORMS) {
    for (const id of person.identities[platform] ?? []) {
      if (!next[platform]?.includes(id)) {
        await deps.store.run('DELETE FROM kv WHERE namespace = ? AND key = ?', [
          'private-chat',
          `${person.id}:${platform}:${id}`,
        ]);
      }
    }
  }
};

/**
 * Keep link redemption and private chat confirmation in one transaction.
 * @param {(deps:ServiceDeps,id:string)=>Promise<Person>} get - Resolve a person
 * @param {(deps:ServiceDeps,id:string,platform:Platform,user:string)=>Promise<Person>} link - Claim an identity
 * @returns {{ createLinkCode: (deps: ServiceDeps, idOrName: string, options?: {
 * ttlMs?: number }) => Promise<{ code: string, expiresAt: number, personId:
 * string }>, redeemLinkCode: (deps: ServiceDeps, code: string, platform:
 * Platform, sender: string | { id: string, channelId: string, chatId: string, lid?: string })
 * => Promise<Person | null> }} The two halves of the linking flow.
 */
export const linkCodes = (get, link) => {
  /**
   * Issues a one-time code a person sends as `/link <code>` from a chat
   * platform to prove that identity is theirs.
   *
   * @param {ServiceDeps} deps - The store and clock
   * @param {string} idOrName - The person's id or name
   * @param {{ ttlMs?: number }} [options] - How long the code stays valid
   * @returns {Promise<{ code: string, expiresAt: number, personId: string }>}
   * The code
   */
  const createLinkCode = async (deps, idOrName, options = {}) => {
    const { store, clock } = deps;
    const person = await get(deps, idOrName);
    const code = newShortCode(LINK_CODE_LENGTH);
    const expiresAt = clock.now() + (options.ttlMs ?? LINK_CODE_TTL_MS);

    await store.run('DELETE FROM link_codes WHERE expires_at < ?', [
      clock.now(),
    ]);
    await store.run(
      'INSERT INTO link_codes (code, person_id, expires_at) VALUES (?, ?, ?)',
      [code, person.id, expiresAt]
    );

    return { code, expiresAt, personId: person.id };
  };

  /**
   * Consumes a link code and links the identity it was sent from.
   *
   * @param {ServiceDeps} deps - The store, transactor and clock
   * @param {string} code - The code, in any case
   * @param {Platform} platform - The chat platform it was sent from
   * @param {string|{id:string,channelId:string,chatId:string,lid?:string}} sender - Sender id or bot-confirmed private chat
   * @returns {Promise<Person | null>} The person, or null for an unknown or
   * expired code
   */
  const redeemLinkCode = (deps, code, platform, sender) =>
    deps.tx.run(async () => {
      const row = await deps.store.get(
        'DELETE FROM link_codes WHERE code = ? RETURNING person_id, expires_at',
        [code.trim().toUpperCase()]
      );

      if (!row || Number(row.expires_at) < deps.clock.now()) {
        return null;
      }

      const person = await link(
        deps,
        row.person_id,
        platform,
        typeof sender === 'string' ? sender : sender.id
      );
      if (typeof sender !== 'string') {
        await confirmChat(deps, person, platform, sender);
      }
      return person;
    });

  return { createLinkCode, redeemLinkCode };
};

/** @param {string} id - Confirmed WhatsApp sender
 * @param {string} chatId - Private conversation
 * @param {string} [lid] - Account resolved by the WhatsApp directory
 * @returns {string | null} The confirmed account address, when known
 */
const whatsappDestination = (id, chatId, lid) => {
  const chat = /^([1-9]\d*)(?::\d+)?@lid$/.exec(chatId);
  if (chat) {
    const account = `${chat[1]}@lid`;
    return id === account || (lid === account && /^[1-9]\d{0,14}$/.test(id))
      ? account
      : null;
  }

  // A phone can be reassigned. Store the directory's account as observed
  // with this private message and use that account for subsequent sends.
  const phone = /^([1-9]\d{0,14})(?::\d+)?@s\.whatsapp\.net$/.exec(chatId);
  return phone &&
    typeof lid === 'string' &&
    /^[1-9]\d*@lid$/.test(lid) &&
    (id === phone[1] || id === lid)
    ? lid
    : null;
};

/**
 * Store proof for the sender and for a first-listed LID proved by this chat.
 * @param {ServiceDeps} deps - Current transaction
 * @param {Person} person - Linked recipient
 * @param {Platform} platform - External platform
 * @param {{id:string,channelId:string,chatId:string,lid?:string}} sender - Observed private chat
 */
const confirmChat = async (
  deps,
  person,
  platform,
  { id, channelId, chatId, lid }
) => {
  const identities = new Set([id]);
  if (platform === 'whatsapp') {
    const account = whatsappDestination(id, chatId, lid);
    if (account && person.identities.whatsapp?.[0] === account) {
      identities.add(account);
    }
  }
  for (const identity of identities) {
    await setValue(deps, {
      namespace: 'private-chat',
      key: `${person.id}:${platform}:${identity}`,
      value: { kind: 'dm', channelId, chatId, ...(lid && { lid }) },
    });
  }
};

/**
 * Check the bot's proof for the precise identity used by the DM adapter.
 * @param {ServiceDeps} deps - Store
 * @param {Person} person - Recipient
 * @param {Platform} platform - External platform
 * @param {{channelId:string,id:string|null}} destination - Bot and destination user
 * @returns {Promise<string | null>} The confirmed private account.
 */
export const verifiedDm = async (deps, person, platform, { channelId, id }) => {
  if (!id || !person.identities[platform]?.includes(id)) {
    return null;
  }
  const proof = await getValue(
    deps,
    'private-chat',
    `${person.id}:${platform}:${id}`
  );
  if (
    proof?.kind !== 'dm' ||
    proof.channelId !== channelId ||
    typeof proof.chatId !== 'string'
  ) {
    return null;
  }
  const { chatId } = proof;
  if (platform === 'whatsapp') {
    return whatsappDestination(id, chatId, proof.lid);
  }
  return matchesChat(platform, id, chatId) ? id : null;
};

/**
 * @param {Platform} platform - External platform
 * @param {string} id - Stored identity
 * @param {string} chatId - Confirmed conversation
 * @returns {boolean} Whether the proof matches the platform's private chat IDs
 */
const matchesChat = (platform, id, chatId) => {
  if (platform === 'slack') {
    return /^[UW][A-Z0-9]+$/.test(id) && /^D[A-Z0-9]+$/.test(chatId);
  }
  return (
    /^[1-9]\d*$/.test(id) &&
    (platform === 'telegram'
      ? chatId === id
      : platform === 'discord' && /^[1-9]\d*$/.test(chatId))
  );
};
