import { REF_ALPHABET } from '#core/constants.mjs';
import { hasErrorCode } from '#core/errors.mjs';
import { newShortCode } from '#core/ids.mjs';

import { LINK_CODE_LENGTH, LINK_CODE_TTL_MS } from './constants.mjs';
import { getValue, setValue } from './kv.mjs';
import { lockPeople } from './people-basics.mjs';

/** @import { Person, Identities, Platform, ServiceDeps } from './types.d.ts' */

/**
 * Forget private confirmations when an identity is removed, even if an
 * administrator later adds the same id again.
 * @param {ServiceDeps} deps - Current transaction
 * @param {Person} person - Previous identities
 * @param {Identities} next - Replacement identities
 */
export const forgetRemoved = async (deps, person, next) => {
  for (const platform of /** @type {const} */ (['telegram', 'discord'])) {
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
 * A refusal that must not undo the redemption: it is thrown after the commit,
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
 * @returns {Promise<number>} How many codes it held, none of which works now
 */
const discardLinkCode = async (deps, text) => {
  const words = new Set(
    text
      .toUpperCase()
      .match(/[A-Z\d]+/g)
      // Only what a code can be, so chat about other things writes nothing.
      ?.filter(
        word =>
          word.length === LINK_CODE_LENGTH &&
          [...word].every(letter => REF_ALPHABET.includes(letter))
      )
  );

  if (words.size === 0) {
    return 0;
  }

  const { changes } = await deps.store.run(
    `DELETE FROM link_codes WHERE code IN (${[...words].map(() => '?')})`,
    [...words]
  );

  return changes;
};

/**
 * Keep link redemption and private chat confirmation in one transaction.
 * @param {(deps:ServiceDeps,id:string)=>Promise<Person>} get - Resolve a person
 * @param {(deps:ServiceDeps,id:string,platform:Platform,user:string)=>Promise<Person>} link - Claim an identity
 * @returns {{ createLinkCode: (deps: ServiceDeps, idOrName: string, options?: {
 * ttlMs?: number }) => Promise<{ code: string, expiresAt: number, personId:
 * string }>, redeemLinkCode: (deps: ServiceDeps, code: string, platform:
 * Platform, sender: string | { id: string, channelId: string, chatId: string })
 * => Promise<Person | null>, discardLinkCode: (deps: ServiceDeps, text: string)
 * => Promise<number> }} The linking flow, and the end of an exposed code.
 */
export const linkCodes = (get, link) => {
  /**
   * Issues a one-time code a person sends as `/link <code>` from a chat
   * platform to prove that identity is theirs.
   *
   * @param {ServiceDeps} deps - The store, transactor and clock
   * @param {string} idOrName - The person's id or name
   * @param {{ ttlMs?: number }} [options] - How long the code stays valid
   * @returns {Promise<{ code: string, expiresAt: number, personId: string }>}
   * The code
   */
  const createLinkCode = (deps, idOrName, options = {}) =>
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
   * Consumes a link code and links the identity it was sent from.
   *
   * @param {ServiceDeps} deps - The store, transactor and clock
   * @param {string} code - The code, in any case
   * @param {Platform} platform - The chat platform it was sent from
   * @param {string|{id:string,channelId:string,chatId:string}} sender - Sender id or bot-confirmed private chat
   * @returns {Promise<Person | null>} The person, or null for an unknown or
   * expired code
   * @throws When the identity belongs to someone else, which also uses up the
   * code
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

      const person = await link(
        deps,
        row.person_id,
        platform,
        typeof sender === 'string' ? sender : sender.id
      ).catch(keepConflict);
      if ('conflict' in person) {
        return person;
      }
      if (
        typeof sender !== 'string' &&
        (platform === 'telegram' || platform === 'discord')
      ) {
        await setValue(deps, {
          namespace: 'private-chat',
          key: `${person.id}:${platform}:${sender.id}`,
          value: {
            kind: 'dm',
            channelId: sender.channelId,
            chatId: sender.chatId,
          },
        });
      }
      return person;
    });

    if (redeemed && 'conflict' in redeemed) {
      throw redeemed.conflict;
    }
    return redeemed;
  };

  return { createLinkCode, redeemLinkCode, discardLinkCode };
};

/**
 * Check the bot's proof for the precise identity used by the DM adapter.
 * @param {ServiceDeps} deps - Store
 * @param {Person} person - Recipient
 * @param {'telegram'|'discord'} platform - External platform
 * @param {{channelId:string,id:string|null}} destination - Bot and destination user
 * @returns {Promise<boolean>} Whether the destination matches the confirmed
 * private chat.
 */
export const verifiedDm = async (deps, person, platform, { channelId, id }) => {
  if (!id || !/^[1-9]\d*$/.test(id)) {
    return false;
  }
  const proof = await getValue(
    deps,
    'private-chat',
    `${person.id}:${platform}:${id}`
  );
  return (
    proof?.kind === 'dm' &&
    proof.channelId === channelId &&
    (platform === 'telegram'
      ? proof.chatId === id
      : /^[1-9]\d*$/.test(proof.chatId))
  );
};
