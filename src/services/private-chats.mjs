import { PLATFORMS } from '#config/constants.mjs';
import { conflict, hasErrorCode } from '#core/errors.mjs';
import { newShortCode } from '#core/ids.mjs';
import { fromJson } from '#store/columns.mjs';

import { LINK_CODE_LENGTH, LINK_CODE_TTL_MS } from './constants.mjs';
import { normalizeId } from './identity-names.mjs';
import { getValue, setValue } from './kv.mjs';
import { lockPeople } from './people-basics.mjs';

/** @import { Person, Identities, Platform, ServiceDeps } from './types.d.ts' */
/** @typedef {{id:string,channelId:string,chatId:string,lid?:string,phoneLid?:string}} PrivateSender */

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
 * Ends every open link code. A code does not name who made it, so none
 * outlives an owner's loss of that role.
 * @param {ServiceDeps} deps - Current transaction
 */
export const endLinkCodes = async ({ store }) => {
  await store.run('DELETE FROM link_codes');
};

/**
 * An identity refusal that uses up the code: it is thrown after the commit,
 * or the code would work again.
 * @param {unknown} error - Why the identity was not linked
 * @returns {{ conflict: unknown }} The conflict, kept for later
 */
const keepConflict = error => {
  if (!hasErrorCode(error, 'E_CONFLICT')) {
    throw error;
  }
  return { conflict: error };
};

/**
 * @param {ServiceDeps} deps - The store
 * @param {string} text - A message, which may hold codes in any case
 * @returns {Promise<void>} Once no code in it works
 */
const discardLinkCode = async (deps, text) => {
  const words = new Set(
    text
      .toUpperCase()
      .match(/[A-Z\d]+/g)
      ?.filter(word => word.length === LINK_CODE_LENGTH)
  );

  if (words.size > 0) {
    await deps.store.run(
      `DELETE FROM link_codes WHERE code IN (${[...words].map(() => '?')})`,
      [...words]
    );
  }
};

/**
 * Issues a one-time code a person sends as `/link <code>` from a chat
 * platform to prove that identity is theirs.
 *
 * @param {(deps:ServiceDeps,id:string)=>Promise<Person>} get - Resolve a person
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {string} idOrName - The person's id or name
 * @param {{ ttlMs?: number }} [options] - How long the code stays valid
 * @returns {Promise<{ code: string, expiresAt: number, personId: string }>}
 * The code
 */
const issueLinkCode = (get, deps, idOrName, options = {}) =>
  deps.tx.run(async () => {
    await lockPeople(deps);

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
  });

/**
 * Keep link redemption and private chat confirmation in one transaction.
 * @param {(deps:ServiceDeps,id:string)=>Promise<Person>} get - Resolve a person
 * @param {(deps:ServiceDeps,id:string,platform:Platform,user:string)=>Promise<Person>} link - Claim an identity
 * @returns {{ createLinkCode: (deps: ServiceDeps, idOrName: string, options?: {
 * ttlMs?: number }) => Promise<{ code: string, expiresAt: number, personId:
 * string }>, redeemLinkCode: (deps: ServiceDeps, code: string, platform:
 * Platform, sender: string | PrivateSender) => Promise<Person | null>,
 * discardLinkCode: typeof discardLinkCode,
 * verifiedDm: (deps:ServiceDeps, person:Person, platform:Platform,
 * destination:{channelId:string,id:string|null}) => Promise<string|null> }} Linking and verification
 */
export const linkCodes = (get, link) => {
  /**
   * Consumes a link code and links the identity it was sent from.
   *
   * @param {ServiceDeps} deps - The store, transactor and clock
   * @param {string} code - The code, in any case
   * @param {Platform} platform - The chat platform it was sent from
   * @param {string|PrivateSender} sender - Sender id or bot-confirmed private chat
   * @returns {Promise<Person | null>} The person, or null for an unknown or
   * expired code
   * @throws When an identity or verified account belongs to someone else. A
   * refusal to link the sender identity uses up the code.
   */
  const redeemLinkCode = async (deps, code, platform, sender) => {
    const redeemed = await deps.tx.run(async () => {
      // Before the code's row: whoever ends every code holds this lock.
      await lockPeople(deps);

      const row = await deps.store.get(
        'DELETE FROM link_codes WHERE code = ? RETURNING person_id, expires_at',
        [code.trim().toUpperCase()]
      );

      if (!row || Number(row.expires_at) < deps.clock.now()) {
        return null;
      }

      const id = typeof sender === 'string' ? sender : sender.id;
      const account =
        platform === 'whatsapp' && typeof sender !== 'string'
          ? whatsappDestination(id, sender.chatId, sender)
          : null;
      if (account) {
        const available = await accountAvailable(deps, account, row.person_id);
        if (!available) {
          throw conflict('This WhatsApp account is linked to someone else');
        }
      }

      const person = await link(deps, row.person_id, platform, id).catch(
        keepConflict
      );
      if ('conflict' in person) {
        return person;
      }
      if (typeof sender !== 'string') {
        await confirmChat(deps, person, platform, { ...sender, account });
      }
      return person;
    });

    if (redeemed && 'conflict' in redeemed) {
      throw redeemed.conflict;
    }
    return redeemed;
  };

  return {
    createLinkCode: issueLinkCode.bind(null, get),
    redeemLinkCode,
    discardLinkCode,
    verifiedDm,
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
 * Reject a claim if any other profile holds the LID directly or through an
 * active private confirmation. Conflicting legacy claims all fail closed.
 * @param {ServiceDeps} deps - Current store (People lock held for writes)
 * @param {string} account - Verified WhatsApp account
 * @param {string | null} personId - Intended recipient, if already registered
 * @returns {Promise<boolean>} Whether this profile may use the account
 */
export const accountAvailable = async ({ store }, account, personId) => {
  const people = await store.all(
    'SELECT id, identities FROM people WHERE id <> ?',
    [personId ?? '']
  );
  const proofs = await store.all(
    'SELECT key, value FROM kv WHERE namespace = ?',
    ['private-chat']
  );
  const byKey = new Map(proofs.map(({ key, value }) => [key, value]));
  for (const person of people) {
    const { whatsapp } = fromJson(
      person.identities,
      /** @type {Identities} */ ({})
    );
    for (const id of whatsapp ?? []) {
      if (normalizeId('whatsapp', id) === account) {
        return false;
      }
      const proof = fromJson(
        byKey.get(`${person.id}:whatsapp:${id}`),
        /** @type {(PrivateSender & {kind:string}) | null} */ (null)
      );
      if (
        proof?.kind === 'dm' &&
        typeof proof.chatId === 'string' &&
        whatsappDestination(id, proof.chatId, proof) === account
      ) {
        return false;
      }
    }
  }
  return true;
};

/**
 * Store proof for the sender and for a first-listed LID proved by this chat.
 * @param {ServiceDeps} deps - Current transaction
 * @param {Person} person - Linked recipient
 * @param {Platform} platform - External platform
 * @param {PrivateSender & {account:string|null}} sender - Observed private chat and verified WhatsApp account
 */
const confirmChat = async (
  deps,
  person,
  platform,
  { id, channelId, chatId, phoneLid, account }
) => {
  const identities = new Set([id]);
  if (account && person.identities.whatsapp?.[0] === account) {
    identities.add(account);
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
 * @param {ServiceDeps} deps - Current store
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
    const account = whatsappDestination(id, chatId, proof);
    if (!account) {
      return null;
    }
    const available = await accountAvailable(deps, account, person.id);
    return available ? account : null;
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
