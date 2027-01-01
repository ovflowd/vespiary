import { hash } from 'node:crypto';

import { newId } from '#core/ids.mjs';
import { bindOperations } from '#core/operations.mjs';

import {
  CODE_TTL_MS,
  GRANT_ID_PREFIX,
  KV,
  REFRESH_TTL_MS,
  REQUEST_TTL_MS,
  UNUSED_CLIENT_TTL_MS,
} from './constants.mjs';

/** @import { Clock } from '#core/types.d.ts' */
/** @import { BoundOperations, Services } from '#services/types.d.ts' */
/**
 * @import {
 *   CodeRecord,
 *   OAuthClient,
 *   PendingRequest,
 *   RefreshRecord,
 *   SignIn,
 *   UsedRecord,
 * } from './types.d.ts'
 */

/** @typedef {{ services: Services, clock: Clock }} StoreDeps */

/**
 * The key a secret value (code, refresh token) is stored under: its SHA-256,
 * so the store never holds one that works.
 *
 * @param {string} value - The secret value
 * @returns {string} Its digest, hex
 */
export const digest = value => hash('sha256', value, 'hex');

/**
 * Every value of a namespace, with its key.
 *
 * @param {StoreDeps} deps - The services
 * @param {string} namespace - The namespace
 * @returns {Promise<{ key: string, value: any }[]>} The entries
 */
const entries = async ({ services }, namespace) => {
  const keys = await services.kv.keys(namespace);
  const found = [];

  for (const key of keys) {
    const value = await services.kv.get(namespace, key);
    if (value) {
      found.push({ key, value });
    }
  }

  return found;
};

/**
 * Reads a value and deletes it, returning it only to the caller whose delete
 * won, and only while it has not expired.
 *
 * @param {StoreDeps} deps - The services and clock
 * @param {string} namespace - The namespace
 * @param {string} key - The key
 * @returns {Promise<any>} The value, or null
 */
const take = async ({ services, clock }, namespace, key) => {
  const value = await services.kv.get(namespace, key);
  if (!value) {
    return null;
  }

  const deleted = await services.kv.delete(namespace, key);
  if (!deleted || value.expiresAt <= clock.now()) {
    return null;
  }

  return value;
};

/**
 * Drops codes, requests, refresh tokens and their tombstones past their
 * lifetime.
 *
 * @param {StoreDeps} deps - The services and clock
 * @returns {Promise<void>}
 */
const prune = async ({ services, clock }) => {
  const now = clock.now();

  await services.kv.prune(KV.codes, now - CODE_TTL_MS);
  await services.kv.prune(KV.requests, now - REQUEST_TTL_MS);
  await services.kv.prune(KV.refresh, now - REFRESH_TTL_MS);
  await services.kv.prune(KV.used, now - REFRESH_TTL_MS);
};

/**
 * Every registered client, oldest first.
 *
 * @param {StoreDeps} deps - The services
 * @returns {Promise<OAuthClient[]>} The clients
 */
const listClients = async deps => {
  const found = await entries(deps, KV.clients);

  return found
    .map(entry => /** @type {OAuthClient} */ (entry.value))
    .toSorted((a, b) => a.createdAt - b.createdAt);
};

/**
 * Forgets clients registered over a day ago and never used: what
 * registration spam leaves behind. One that got its first token since it was
 * read is not the same any more, and stays.
 *
 * @param {StoreDeps} deps - The services and clock
 * @returns {Promise<number>} How many were forgotten
 */
const pruneClients = async deps => {
  const clients = await listClients(deps);
  const cutoff = deps.clock.now() - UNUSED_CLIENT_TTL_MS;
  const stale = clients.filter(
    client => client.lastUsedAt === null && client.createdAt < cutoff
  );

  for (const client of stale) {
    await deps.services.kv.compareAndSet(
      KV.clients,
      client.id,
      client,
      undefined
    );
  }

  return stale.length;
};

/**
 * Drops what has expired, and the clients never used within a day, so a
 * quiet server forgets them too, not only one that issues tokens or takes
 * registrations.
 *
 * @param {StoreDeps} deps - The services and clock
 * @returns {Promise<void>}
 */
const sweep = async deps => {
  await prune(deps);
  await pruneClients(deps);
};

/**
 * Deletes a client, then its refresh tokens. The client goes first: a token
 * request that still found it has stored its refresh token by then, so the
 * sweep below finds that one too, and any later request finds no client.
 *
 * @param {StoreDeps} deps - The services
 * @param {string} id - The client id
 * @returns {Promise<RefreshRecord[]>} The refresh tokens it had
 */
const removeClient = async (deps, id) => {
  await deps.services.kv.delete(KV.clients, id);

  const found = await entries(deps, KV.refresh);
  const own = found.filter(entry => entry.value.clientId === id);

  for (const entry of own) {
    await deps.services.kv.delete(KV.refresh, entry.key);
  }

  return own.map(entry => /** @type {RefreshRecord} */ (entry.value));
};

/**
 * The live refresh tokens of a client.
 *
 * @param {StoreDeps} deps - The services and clock
 * @param {string} clientId - The client
 * @returns {Promise<RefreshRecord[]>} Their records
 */
const grantsOf = async (deps, clientId) => {
  const now = deps.clock.now();
  const found = await entries(deps, KV.refresh);

  return found
    .map(entry => /** @type {RefreshRecord} */ (entry.value))
    .filter(record => record.clientId === clientId && record.expiresAt > now);
};

/**
 * The live refresh tokens of the grants a person approved.
 *
 * @param {StoreDeps} deps - The services and clock
 * @param {string} personId - The person, by id
 * @returns {Promise<RefreshRecord[]>} Their records
 */
const grantsApprovedBy = async (deps, personId) => {
  const now = deps.clock.now();
  const found = await entries(deps, KV.refresh);

  return found
    .map(entry => /** @type {RefreshRecord} */ (entry.value))
    .filter(
      record => record.approvedById === personId && record.expiresAt > now
    );
};

/**
 * A registered client.
 *
 * @param {StoreDeps} deps - The services
 * @param {string} id - The client id
 * @returns {Promise<OAuthClient | null>} The client
 */
const getClient = async ({ services }, id) => {
  const client = await services.kv.get(KV.clients, id);

  return client ?? null;
};

/**
 * Saves a client.
 *
 * @param {StoreDeps} deps - The services
 * @param {OAuthClient} client - The client
 * @returns {Promise<void>}
 */
const saveClient = async ({ services }, client) => {
  await services.kv.set(KV.clients, client.id, client);
};

/**
 * Notes that a client was just used, only while it is still registered: a
 * removal racing a token request must not be undone by writing the client
 * back.
 *
 * @param {StoreDeps} deps - The services and clock
 * @param {OAuthClient} client - The client
 * @returns {Promise<boolean>} Whether the client is still registered
 */
const touchClient = async ({ services, clock }, client) => {
  const current = await services.kv.get(KV.clients, client.id);

  if (!current) {
    return false;
  }

  const touched = await services.kv.compareAndSet(
    KV.clients,
    client.id,
    current,
    {
      ...current,
      lastUsedAt: clock.now(),
    }
  );

  if (touched) {
    return true;
  }

  // Lost to another touch, which left it registered, or to a removal.
  const still = await services.kv.get(KV.clients, client.id);

  return Boolean(still);
};

/**
 * Keeps an authorization request until the consent page is answered.
 *
 * @param {StoreDeps} deps - The services
 * @param {string} id - The request id the page carries
 * @param {PendingRequest} request - The request
 * @returns {Promise<void>}
 */
const putRequest = async ({ services }, id, request) => {
  await services.kv.set(KV.requests, id, request);
};

/**
 * Takes a pending request, once.
 *
 * @param {StoreDeps} deps - The services and clock
 * @param {string} id - The request id
 * @returns {Promise<PendingRequest | null>} The request
 */
const takeRequest = (deps, id) => take(deps, KV.requests, id);

/**
 * Where an approval is noted until its tokens are issued: the code record is
 * gone once the code is taken, and a revoke has to find the grant till then.
 *
 * @param {string} grantId - The grant
 * @returns {string} The key, which no code's digest can be
 */
const approvalKey = grantId => `grant:${grantId}`;

/**
 * Keeps a code's grant under the code's digest, with the id of the grant it
 * will start: every request that presents the code has to end the same one.
 *
 * @param {StoreDeps} deps - The services
 * @param {string} code - The code
 * @param {CodeRecord} record - What it grants
 * @returns {Promise<void>}
 */
const putCode = async ({ services, clock }, code, record) => {
  const grantId = newId(GRANT_ID_PREFIX, clock.now());
  const { clientId, approvedById } = record;

  await services.kv.set(KV.codes, approvalKey(grantId), {
    grantId,
    clientId,
    approvedById,
  });
  await services.kv.set(KV.codes, digest(code), { ...record, grantId });
};

/**
 * Forgets the note of an approval whose tokens are issued.
 *
 * @param {StoreDeps} deps - The services
 * @param {string} grantId - The grant
 * @returns {Promise<void>}
 */
const codeIssued = async ({ services }, grantId) => {
  await services.kv.delete(KV.codes, approvalKey(grantId));
};

/**
 * Reads a code's grant without using it up.
 *
 * @param {StoreDeps} deps - The services
 * @param {string} code - The code
 * @returns {Promise<CodeRecord | null>} What it grants
 */
const findCode = async ({ services }, code) => {
  const record = await services.kv.get(KV.codes, digest(code));

  return record ?? null;
};

/**
 * Takes a code's grant, once.
 *
 * @param {StoreDeps} deps - The services and clock
 * @param {string} code - The code
 * @returns {Promise<CodeRecord | null>} What it grants
 */
const takeCode = (deps, code) => take(deps, KV.codes, digest(code));

/**
 * Keeps a refresh token's grant under the token's digest.
 *
 * @param {StoreDeps} deps - The services
 * @param {string} token - The refresh token
 * @param {RefreshRecord} record - What it grants
 * @returns {Promise<void>}
 */
const putRefresh = async ({ services }, token, record) => {
  await services.kv.set(KV.refresh, digest(token), record);
};

/**
 * Takes a refresh token's grant, once: every use replaces the token.
 *
 * @param {StoreDeps} deps - The services and clock
 * @param {string} token - The refresh token
 * @returns {Promise<RefreshRecord | null>} What it grants
 */
const takeRefresh = (deps, token) => take(deps, KV.refresh, digest(token));

/**
 * Reads a refresh token's grant without using it up.
 *
 * @param {StoreDeps} deps - The services
 * @param {string} token - The refresh token
 * @returns {Promise<RefreshRecord | null>} What it grants
 */
const findRefresh = async ({ services }, token) => {
  const record = await services.kv.get(KV.refresh, digest(token));

  return record ?? null;
};

/**
 * Deletes a refresh token.
 *
 * @param {StoreDeps} deps - The services
 * @param {string} token - The refresh token
 * @returns {Promise<boolean>} Whether it existed
 */
const deleteRefresh = ({ services }, token) =>
  services.kv.delete(KV.refresh, digest(token));

/**
 * Ends a grant: marks it ended, then deletes every refresh token of it.
 *
 * @param {StoreDeps} deps - The services
 * @param {string} grantId - The grant
 * @returns {Promise<RefreshRecord[]>} The refresh tokens it had
 */
const dropGrant = async (deps, grantId) => {
  // Safe beside a token request: this marks first and lists after, `issue`
  // stores its token first and reads the mark after, so one sees the other.
  await deps.services.kv.set(KV.used, `ended:${grantId}`, { grantId });

  const found = await entries(deps, KV.refresh);
  const own = found.filter(entry => entry.value.grantId === grantId);

  for (const entry of own) {
    await deps.services.kv.delete(KV.refresh, entry.key);
  }

  return own.map(entry => /** @type {RefreshRecord} */ (entry.value));
};

/**
 * Whether a grant has ended, so no token request may add to it.
 *
 * @param {StoreDeps} deps - The services
 * @param {string} grantId - The grant
 * @returns {Promise<boolean>} Whether it ended
 */
const grantEnded = async ({ services }, grantId) => {
  const mark = await services.kv.get(KV.used, `ended:${grantId}`);

  return Boolean(mark);
};

/**
 * Notes the sign-in of an access token about to be replaced, for one that a
 * version noting none issued: afterwards no refresh token names it.
 *
 * @param {StoreDeps} deps - The services
 * @param {RefreshRecord} record - The refresh token that names it
 * @returns {Promise<void>}
 */
const noteSignIn = async ({ services }, record) => {
  const { accessTokenId, grantId, clientId, approvedById } = record;

  await services.kv.set(KV.access, accessTokenId, {
    grantId,
    clientId,
    approvedById: approvedById ?? null,
  });
};

/**
 * The sign-in an access token came from, also one replaced since.
 *
 * @param {StoreDeps} deps - The services
 * @param {string} tokenId - The access token
 * @returns {Promise<SignIn | null>} The sign-in, or null for any other token
 */
const signInOf = async (deps, tokenId) => {
  const noted = await deps.services.kv.get(KV.access, tokenId);

  if (noted) {
    return noted;
  }

  // One issued by a version that noted nothing is only in its refresh record.
  const found = await entries(deps, KV.refresh);
  const held = found.find(entry => entry.value.accessTokenId === tokenId);

  return held?.value ?? null;
};

/**
 * Deletes the codes that a person approved for a client and that have given no
 * tokens yet, also one being redeemed right now.
 *
 * @param {StoreDeps} deps - The services
 * @param {Pick<SignIn, 'clientId' | 'approvedById'>} signIn - Whose, for what
 * @returns {Promise<string[]>} The grants they would start, for the caller to
 * end
 */
const dropCodes = async (deps, { clientId, approvedById }) => {
  const found = await entries(deps, KV.codes);
  const own = found.filter(
    ({ value }) =>
      value.clientId === clientId && value.approvedById === approvedById
  );

  for (const { key } of own) {
    await deps.services.kv.delete(KV.codes, key);
  }

  return [...new Set(own.map(({ value }) => String(value.grantId)))];
};

/**
 * Remembers a code or refresh token that was used, by its digest, with the
 * grant it belongs to: presented again, it gives a thief away (RFC 9700
 * §4.14.2, RFC 6749 §4.1.2).
 *
 * @param {StoreDeps} deps - The services
 * @param {'code' | 'refresh'} kind - What was used
 * @param {string} value - The code or token
 * @param {UsedRecord} record - The grant it belongs to
 * @returns {Promise<void>}
 */
const putUsed = async ({ services }, kind, value, record) => {
  await services.kv.set(KV.used, `${kind}:${digest(value)}`, record);
};

/**
 * The grant a used code or refresh token belonged to.
 *
 * @param {StoreDeps} deps - The services
 * @param {'code' | 'refresh'} kind - What was presented
 * @param {string} value - The code or token
 * @returns {Promise<UsedRecord | null>} The grant, or null when it was never
 * used
 */
const findUsed = async ({ services }, kind, value) => {
  const record = await services.kv.get(KV.used, `${kind}:${digest(value)}`);

  return record ?? null;
};

/**
 * @typedef {BoundOperations<{
 * prune: typeof prune,
 * listClients: typeof listClients,
 * pruneClients: typeof pruneClients,
 * removeClient: typeof removeClient,
 * grantsOf: typeof grantsOf,
 * grantsApprovedBy: typeof grantsApprovedBy,
 * getClient: typeof getClient,
 * saveClient: typeof saveClient,
 * touchClient: typeof touchClient,
 * putRequest: typeof putRequest,
 * takeRequest: typeof takeRequest,
 * putCode: typeof putCode,
 * findCode: typeof findCode,
 * takeCode: typeof takeCode,
 * codeIssued: typeof codeIssued,
 * putRefresh: typeof putRefresh,
 * takeRefresh: typeof takeRefresh,
 * findRefresh: typeof findRefresh,
 * deleteRefresh: typeof deleteRefresh,
 * dropGrant: typeof dropGrant,
 * grantEnded: typeof grantEnded,
 * noteSignIn: typeof noteSignIn,
 * signInOf: typeof signInOf,
 * dropCodes: typeof dropCodes,
 * putUsed: typeof putUsed,
 * findUsed: typeof findUsed,
 * sweep: typeof sweep
 * }>} OAuthStore
 */

/**
 * Clients, pending consent requests, codes, refresh tokens and the codes and
 * refresh tokens already used, in the shared `kv` table so any node of a
 * cluster can answer any step. Codes, requests and refresh tokens are taken
 * once.
 *
 * @param {StoreDeps} deps - The services and clock
 * @returns {OAuthStore} Operations bound to the instance's services and clock.
 */
export const createOAuthStore = deps =>
  bindOperations(deps, {
    prune,
    listClients,
    pruneClients,
    removeClient,
    grantsOf,
    grantsApprovedBy,
    getClient,
    saveClient,
    touchClient,
    putRequest,
    takeRequest,
    putCode,
    findCode,
    takeCode,
    codeIssued,
    putRefresh,
    takeRefresh,
    findRefresh,
    deleteRefresh,
    dropGrant,
    grantEnded,
    noteSignIn,
    signInOf,
    dropCodes,
    putUsed,
    findUsed,
    sweep,
  });
