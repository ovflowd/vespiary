import { timingSafeEqual } from 'node:crypto';

import { z } from 'zod';

import { newId, randomToken } from '#core/ids.mjs';

import {
  CLIENT_AUTH_METHODS,
  CLIENT_ID_PREFIX,
  LOOPBACK_HOSTS,
  MAX_CLIENTS,
  REFUSED_SCHEMES,
} from './constants.mjs';
import { OAuthError } from './errors.mjs';
import { digest } from './store.mjs';

/** @import { Clock } from '#core/types.d.ts' */
/** @import { OAuthStore } from './store.mjs' */
/** @import { ClientView, OAuthClient } from './types.d.ts' */

/**
 * Client metadata (RFC 7591 §2). Fields Vespiary does not use are accepted
 * and ignored, as the RFC asks.
 */
export const metadataSchema = z.looseObject({
  redirect_uris: z.array(z.string().min(1).max(2000)).min(1).max(10),
  client_name: z.string().trim().min(1).max(200).optional(),
  // RFC 7591 §2: omitted means client_secret_basic.
  token_endpoint_auth_method: z
    .enum(CLIENT_AUTH_METHODS)
    .default('client_secret_basic'),
  grant_types: z.array(z.string().max(100)).max(10).optional(),
  response_types: z.array(z.string().max(100)).max(10).optional(),
});

const GRANT_TYPES = new Set(['authorization_code', 'refresh_token']);

/**
 * A display name without control characters, at most 100 characters.
 *
 * @param {string | undefined} name - The name the client sent
 * @returns {string} The name, or `MCP client`
 */
const cleanName = name => {
  const cleaned = (name ?? '')
    .replaceAll(/\p{Cc}/gu, ' ')
    .trim()
    .slice(0, 100);

  return cleaned || 'MCP client';
};

/**
 * Throws unless a redirect URI is one Vespiary will send a code to: no
 * fragment, not a script or file scheme, and plain `http:` only to this
 * machine (RFC 8252 §7.3). Private-use schemes of native apps pass.
 *
 * @param {string} uri - The redirect URI
 * @returns {void}
 */
const assertRedirectUri = uri => {
  const url = URL.parse(uri);

  if (!url || url.hash || REFUSED_SCHEMES.has(url.protocol)) {
    throw new OAuthError('invalid_redirect_uri', `refused redirect URI ${uri}`);
  }

  if (url.protocol === 'http:' && !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new OAuthError(
      'invalid_redirect_uri',
      `redirect URI ${uri} must be https, or http to localhost`
    );
  }
};

/**
 * Makes room for one more client when `max` are registered, by forgetting
 * the oldest that never got a token: registration is anonymous, so spam
 * must not lock out the next real client. Clients that got tokens are never
 * evicted; with `max` of those, registering is refused.
 *
 * @param {OAuthStore} store - The store
 * @param {number} max - How many clients may be registered
 * @returns {Promise<void>}
 */
const makeRoom = async (store, max) => {
  await store.pruneClients();
  const existing = await store.listClients();
  const excess = existing.length - max + 1;

  if (excess <= 0) {
    return;
  }

  const unused = existing.filter(client => client.lastUsedAt === null);

  if (unused.length < excess) {
    throw new OAuthError(
      'invalid_client_metadata',
      `${max} clients are registered: an admin removes some with \`vespiary mcp clients rm\``
    );
  }

  for (const client of unused.slice(0, excess)) {
    await store.removeClient(client.id);
  }
};

/**
 * Registers a client (RFC 7591 §3), keeping at most `maxClients`. A
 * confidential client gets a secret, shown once.
 *
 * @param {{ store: OAuthStore, clock: Clock, maxClients?: number }} deps
 * - The store, the clock and the cap (`MAX_CLIENTS` unless a test lowers it)
 * @param {unknown} body - The client metadata
 * @returns {Promise<Record<string, unknown>>} The registration response
 */
export const registerClient = async (
  { store, clock, maxClients = MAX_CLIENTS },
  body
) => {
  const parsed = metadataSchema.safeParse(body ?? {});

  if (!parsed.success) {
    throw new OAuthError(
      'invalid_client_metadata',
      parsed.error.issues.map(issue => issue.message).join('; ')
    );
  }

  const metadata = parsed.data;

  for (const uri of metadata.redirect_uris) {
    assertRedirectUri(uri);
  }

  if (metadata.grant_types?.some(grant => !GRANT_TYPES.has(grant))) {
    throw new OAuthError(
      'invalid_client_metadata',
      'grant_types may only be authorization_code and refresh_token'
    );
  }

  if (metadata.response_types?.some(type => type !== 'code')) {
    throw new OAuthError(
      'invalid_client_metadata',
      'response_types: code only'
    );
  }

  await makeRoom(store, maxClients);

  const confidential = metadata.token_endpoint_auth_method !== 'none';
  const secret = confidential ? randomToken(32) : null;
  /** @type {OAuthClient} */
  const client = {
    id: newId(CLIENT_ID_PREFIX, clock.now()),
    name: cleanName(metadata.client_name),
    redirectUris: metadata.redirect_uris,
    authMethod: metadata.token_endpoint_auth_method,
    secretHash: secret ? digest(secret) : null,
    createdAt: clock.now(),
    lastUsedAt: null,
  };

  await store.saveClient(client);

  return {
    client_id: client.id,
    client_id_issued_at: Math.floor(client.createdAt / 1000),
    ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
    client_name: client.name,
    redirect_uris: client.redirectUris,
    grant_types: [...GRANT_TYPES],
    response_types: ['code'],
    token_endpoint_auth_method: client.authMethod,
  };
};

/**
 * Decodes one half of HTTP Basic client credentials, which RFC 6749 §2.3.1
 * percent-encodes. Malformed encoding is the client's error, not a 500.
 *
 * @param {string} value - The encoded id or secret
 * @returns {string} The decoded value
 */
const decodeCredential = value => {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new OAuthError('invalid_client', 'malformed Basic credentials', 401);
  }
};

/**
 * The client id and secret a token or revocation request presents: HTTP
 * Basic (`client_secret_basic`) or the form (`client_secret_post`, or just
 * `client_id` for a public client).
 *
 * @param {string | undefined} header - The Authorization header
 * @param {{ client_id?: string, client_secret?: string }} form - The form's
 * client fields
 * @returns {{ id: string, secret: string | null, basic: boolean }} The
 * credentials
 */
export const clientCredentials = (header, form) => {
  const basic = /^Basic\s+(\S+)\s*$/i.exec(header ?? '');

  if (basic?.[1]) {
    const decoded = Buffer.from(basic[1], 'base64').toString('utf8');
    const colon = decoded.indexOf(':');

    if (colon < 0) {
      throw new OAuthError(
        'invalid_client',
        'malformed Basic credentials',
        401
      );
    }

    return {
      id: decodeCredential(decoded.slice(0, colon)),
      secret: decodeCredential(decoded.slice(colon + 1)),
      basic: true,
    };
  }

  if (!form.client_id) {
    throw new OAuthError('invalid_client', 'client_id is missing', 401);
  }

  return {
    id: form.client_id,
    secret: form.client_secret ?? null,
    basic: false,
  };
};

/**
 * Finds the client a request names and checks its secret in constant time,
 * by the method it registered with.
 *
 * @param {OAuthStore} store - The store
 * @param {{ id: string, secret: string | null, basic: boolean }} credentials
 * - What the request presented
 * @returns {Promise<OAuthClient>} The client
 */
export const authenticateClient = async (store, credentials) => {
  const client = await store.getClient(credentials.id);

  if (!client) {
    throw new OAuthError('invalid_client', 'unknown client', 401);
  }

  if (client.authMethod === 'none') {
    return client;
  }

  const expected = Buffer.from(client.secretHash ?? '', 'hex');
  const presented = Buffer.from(digest(credentials.secret ?? ''), 'hex');
  const matches =
    credentials.secret !== null &&
    expected.length === presented.length &&
    timingSafeEqual(expected, presented);

  if (!matches) {
    throw new OAuthError('invalid_client', 'wrong client secret', 401);
  }

  return client;
};

/**
 * A client as the admin API shows it: never its secret's digest.
 *
 * @param {OAuthStore} store - The store
 * @param {OAuthClient} client - The client
 * @returns {Promise<ClientView>} The view, with its live grants
 */
export const clientView = async (store, client) => {
  const grants = await store.grantsOf(client.id);

  return {
    id: client.id,
    name: client.name,
    redirectUris: client.redirectUris,
    authMethod: client.authMethod,
    createdAt: client.createdAt,
    lastUsedAt: client.lastUsedAt,
    grants: grants.map(grant => ({
      role: grant.role,
      permissions: grant.permissions,
      access: grant.access,
      approvedBy: grant.approvedBy,
      createdAt: grant.createdAt,
      expiresAt: grant.expiresAt,
    })),
  };
};
