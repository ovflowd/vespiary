import { conflict, invalid } from '#core/errors.mjs';

import { guardNewPasskey } from './git-personal.mjs';
import { lockPeople } from './people-checks.mjs';
import { addCredential } from './web-credentials.mjs';
import { completeSetup, createInvite } from './web-setup.mjs';

/** @import { GitGone } from './git-personal.mjs' */
/**
 * @import {
 *   Person,
 *   PersonRole,
 *   PersonTarget,
 *   WebAuthnCredential,
 *   WebPeopleDeps,
 * } from './types.d.ts'
 */

/**
 * The person a passkey or an invite is for: an existing one by id, name or
 * alias, or one added now. Call it inside the transaction that uses it, so a
 * person added for a passkey that then fails to store is not kept.
 *
 * @param {WebPeopleDeps} deps - The people service
 * @param {PersonTarget} target - An id, name or alias, or a new person
 * @param {{ roles: PersonRole[] }} defaults - What a new person gets unless
 * the target says otherwise
 * @returns {Promise<{ person: Person, created: boolean }>} The person, and
 * whether they were added
 */
const resolvePerson = async ({ people }, target, defaults) => {
  if (typeof target === 'string') {
    const person = await people.get(target);

    return { person, created: false };
  }

  const person = await people.create(
    /** @type {any} */ ({ ...defaults, ...target })
  );

  return { person, created: true };
};

/**
 * Issues an invite for a person, adding them first when they are new, in one
 * transaction.
 *
 * @param {WebPeopleDeps} deps - The store, transactor, clock and people
 * @param {{ person: PersonTarget, label?: string, ttlMs?: number, by?: string | null }} input
 * - Whose passkey it adds (a new person is a `member` unless roles are
 * given), a name to suggest for it, how long the invite stays valid, and who
 * makes it: a person, or `cli` on the server
 * @returns
 * {Promise<{ code: string, idHash: string, expiresAt: number, label: string, person: { id: string, name: string }, created: boolean }>}
 * The invite code, shown once, the digest prefix that identifies it, its
 * person, and whether they were added
 */
export const inviteFor = (deps, input) =>
  deps.tx.run(async () => {
    await lockPeople(deps);

    const { person, created } = await resolvePerson(deps, input.person, {
      roles: ['member'],
    });
    const invite = await createInvite(deps, {
      personId: person.id,
      label: input.label,
      ttlMs: input.ttlMs,
      by: input.by,
    });

    return { ...invite, person: { id: person.id, name: person.name }, created };
  });

/**
 * Stores the first passkey for the owner and closes setup, in one
 * transaction: the owner is an existing person with the owner role, or one
 * added now with it. Setup closes first, so two browsers racing with the same
 * setup code can't both get in: the second waits for the first to commit,
 * then finds setup closed.
 *
 * @param {WebPeopleDeps} deps - The store, transactor, clock and people
 * @param
 * {{ credential: Omit<Parameters<typeof addCredential>[1], 'personId'>, person: PersonTarget }}
 * input - The passkey from the ceremony, and who the owner is
 * @returns
 * {Promise<{ credential: WebAuthnCredential, person: Person, created: boolean }>}
 * The passkey, its owner, and whether they were added
 */
export const addFirstPasskey = (deps, input) =>
  deps.tx.run(async () => {
    // Before the setup row, as `createSetupCode` does.
    await lockPeople(deps);

    const closed = await completeSetup(deps);

    if (!closed) {
      throw conflict('setup was completed meanwhile: sign in instead');
    }

    /** @type {PersonRole[]} */
    const roles = ['owner'];
    const target =
      typeof input.person === 'string'
        ? input.person
        : { ...input.person, roles };
    const { person, created } = await resolvePerson(deps, target, { roles });

    if (!person.roles.includes('owner')) {
      throw invalid(
        `${person.name} is not an owner: give the owner's name, or a new name`
      );
    }

    const credential = await addCredential(deps, {
      ...input.credential,
      personId: person.id,
    });

    return { credential, person, created };
  });

/**
 * Stores a passkey for a person who exists, from an invite or a signed-in
 * session. One that somebody else gave them costs them their Git accounts.
 *
 * @param {WebPeopleDeps} deps - The store, clock and people
 * @param
 * {{ credential: Omit<Parameters<typeof addCredential>[1], 'personId'>, person: string, by?: string | null }}
 * input - The passkey from the ceremony, the person's id or name, and who gave
 * it: a person, or `cli` on the server
 * @returns {Promise<{ credential: WebAuthnCredential, person: Person, git: GitGone }>}
 * The passkey, its person, and what went of their Git accounts
 */
export const addPasskeyFor = (deps, input) =>
  deps.tx.run(async () => {
    await lockPeople(deps);
    const person = await deps.people.get(input.person);
    const credential = await addCredential(deps, {
      ...input.credential,
      personId: person.id,
    });
    const git = await guardNewPasskey(deps, {
      personId: person.id,
      by: input.by,
      passkey: credential.userLabel,
    });

    return { credential, person, git };
  });
