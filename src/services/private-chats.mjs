import { PLATFORMS } from '#config/constants.mjs';
import { newShortCode } from '#core/ids.mjs';

import { LINK_CODE_LENGTH, LINK_CODE_TTL_MS } from './constants.mjs';
import { getValue, setValue } from './kv.mjs';

/** @import { Person, Identities, Platform, ServiceDeps } from './types.d.ts' */
/** @typedef {{id:string,channelId:string,chatId:string,lid?:string,phoneLid?:string}} PrivateSender */
/** @typedef {(deps:ServiceDeps,platform:Platform,id:string)=>Promise<Person|null>} FindIdentity */
/** @typedef {ServiceDeps & {findIdentity:FindIdentity}} PrivateChatDeps */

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
 * @param {FindIdentity} findIdentity - Resolve current identity ownership
 * @returns {{ createLinkCode: (deps: ServiceDeps, idOrName: string, options?: {
 * ttlMs?: number }) => Promise<{ code: string, expiresAt: number, personId:
 * string }>, redeemLinkCode: (deps: ServiceDeps, code: string, platform:
 * Platform, sender: string | PrivateSender)
 * => Promise<Person | null>, verifiedDm: (deps:ServiceDeps, person:Person, platform:Platform,
 * destination:{channelId:string,id:string|null}) => Promise<string|null> }} Linking and verification
 */
export const linkCodes = (get, link, findIdentity) => {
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
   * @param {string|PrivateSender} sender - Sender id or bot-confirmed private chat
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
        await confirmChat({ ...deps, findIdentity }, person, platform, sender);
      }
      return person;
    });

  return {
    createLinkCode,
    redeemLinkCode,
    /**
     * Verify the private destination against the current identity owner.
     * @param {ServiceDeps} deps - Current store
     * @param {Person} person - Recipient
     * @param {Platform} platform - External platform
     * @param {{channelId:string,id:string|null}} destination - Bot and destination user
     * @returns {Promise<string|null>} Verified account
     */
    verifiedDm: (deps, person, platform, destination) =>
      verifiedDm({ ...deps, findIdentity }, person, platform, destination),
  };
};

/** @param {string} id - Confirmed WhatsApp sender
 * @param {string} chatId - Private conversation
 * @param {{lid?:string,phoneLid?:string}} evidence - Account from the private message or a fresh server lookup
 * @returns {string | null} The confirmed account address, when known
 */
const whatsappDestination = (id, chatId, { lid, phoneLid }) => {
  const chat = /^([1-9]\d*)(?::\d+)?@lid$/.exec(chatId);
  if (chat) {
    const account = `${chat[1]}@lid`;
    return id === account || (lid === account && /^[1-9]\d{0,14}$/.test(id))
      ? account
      : null;
  }

  // Old phone-addressed proofs used a cached directory answer in `lid`.
  const phone = /^([1-9]\d{0,14})(?::\d+)?@s\.whatsapp\.net$/.exec(chatId);
  return phone &&
    typeof phoneLid === 'string' &&
    /^[1-9]\d*@lid$/.test(phoneLid) &&
    (id === phone[1] || id === phoneLid)
    ? phoneLid
    : null;
};

/**
 * An account explicitly linked to another person cannot confirm a phone alias.
 * @param {PrivateChatDeps} deps - Current store and identity lookup
 * @param {Person} person - Recipient
 * @param {string} id - Person's identity used by the private chat
 * @param {{chatId:string,lid?:string,phoneLid?:string}} evidence - Private chat and account evidence
 * @returns {Promise<string|null>} Verified account
 */
const privateAccount = async (deps, person, id, evidence) => {
  const account = whatsappDestination(id, evidence.chatId, evidence);
  if (!account || person.identities.whatsapp?.includes(account)) {
    return account;
  }
  const owner = await deps.findIdentity(deps, 'whatsapp', account);
  return !owner || owner.id === person.id ? account : null;
};

/**
 * Store proof for the sender and for a first-listed LID proved by this chat.
 * @param {PrivateChatDeps} deps - Current transaction and identity lookup
 * @param {Person} person - Linked recipient
 * @param {Platform} platform - External platform
 * @param {PrivateSender} sender - Observed private chat
 */
const confirmChat = async (
  deps,
  person,
  platform,
  { id, channelId, chatId, lid, phoneLid }
) => {
  const identities = new Set([id]);
  let account = null;
  if (platform === 'whatsapp') {
    account = await privateAccount(deps, person, id, {
      chatId,
      lid,
      phoneLid,
    });
    if (account && person.identities.whatsapp?.[0] === account) {
      identities.add(account);
    }
  }
  for (const identity of identities) {
    await setValue(deps, {
      namespace: 'private-chat',
      key: `${person.id}:${platform}:${identity}`,
      value: {
        kind: 'dm',
        channelId,
        chatId,
        ...(account && { lid: account }),
        ...(account && phoneLid && { phoneLid: account }),
      },
    });
  }
};

/**
 * Check the bot's proof for the precise identity used by the DM adapter.
 * @param {PrivateChatDeps} deps - Current store and identity lookup
 * @param {Person} person - Recipient
 * @param {Platform} platform - External platform
 * @param {{channelId:string,id:string|null}} destination - Bot and destination user
 * @returns {Promise<string | null>} The confirmed private account.
 */
const verifiedDm = async (deps, person, platform, { channelId, id }) => {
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
    return privateAccount(deps, person, id, { ...proof, chatId });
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
