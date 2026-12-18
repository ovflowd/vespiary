/** @import { WebAuthnCredential } from '#services/types.d.ts' */

/**
 * A passkey as the API shows it, with the person it belongs to.
 *
 * @param {WebAuthnCredential} credential - The stored credential
 * @param {string | null | undefined} currentId - The passkey of the caller's
 * session, if any
 * @returns
 * {{ id: string, label: string, person: { id: string, name: string } | null, transports: unknown, aaguid: string | null, createdAt: number, lastUsedAt: number | null, current: boolean }}
 * The public view
 */
export const toPasskey = (credential, currentId) => ({
  id: credential.id,
  label: credential.userLabel,
  person: credential.personId
    ? { id: credential.personId, name: credential.personName ?? '' }
    : null,
  transports: credential.transports,
  aaguid: credential.aaguid,
  createdAt: credential.createdAt,
  lastUsedAt: credential.lastUsedAt,
  current: credential.id === currentId,
});
