import type { FastifyReply, FastifyRequest } from 'fastify';

import type { TokenPermission } from '#services/types.d.ts';
import type { ModuleContext } from '#src/types.d.ts';

import type { CLIENT_AUTH_METHODS, OAUTH_ROLES } from './constants.mjs';
import type { OAuthStore } from './store.mjs';

export type OAuthRole = (typeof OAUTH_ROLES)[number];

export type ClientAuthMethod = (typeof CLIENT_AUTH_METHODS)[number];

/** A client registered through dynamic client registration (RFC 7591). */
export interface OAuthClient {
  id: string;
  name: string;
  redirectUris: string[];
  authMethod: ClientAuthMethod;
  /** SHA-256 of the client secret, hex; null for a public client. */
  secretHash: string | null;
  createdAt: number;
  /** When a person last authorized it or it last redeemed a token. */
  lastUsedAt: number | null;
}

/** An authorization request waiting on the consent page. */
export interface PendingRequest {
  clientId: string;
  redirectUri: string;
  state: string | null;
  codeChallenge: string;
  resource: string;
  role: OAuthRole;
  /**
   * The list shown on a personal consent page: with switches, only `owner`, for
   * whoever is one.
   */
  offered?: TokenPermission[];
  /** The switches shown on it; a page of an older version has none. */
  boxes?: string[];
  /** The dashboard session that saw the page; only it may answer. */
  sessionKey: string;
  expiresAt: number;
}

/** What a code or refresh token grants. */
export interface Grant {
  clientId: string;
  role: OAuthRole;
  resource: string;
  /** Absent on older, role-only grants. */
  permissions?: TokenPermission[];
  /** The switches of the grant; absent on one from before them. */
  access?: string[];
  /** The person who approved it on the consent page. */
  approvedBy: string;
  /**
   * Their id on People, so the grant follows them: absent on a grant made
   * before grants recorded it.
   */
  approvedById?: string | null;
  createdAt: number;
  expiresAt: number;
}

export interface CodeRecord extends Grant {
  /**
   * The grant its tokens start, set when the code is stored: absent only on a
   * code an older version stored, which is refused.
   */
  grantId?: string;
  redirectUri: string;
  codeChallenge: string;
}

export interface RefreshRecord extends Grant {
  /** The grant it carries on, from the code through every refresh. */
  grantId: string;
  /** The access token issued with it, revoked when it is used or revoked. */
  accessTokenId: string;
}

/** The sign-in an access token came from. */
export type SignIn = Pick<
  RefreshRecord,
  'grantId' | 'clientId' | 'approvedById'
>;

/** A code or refresh token already used, and the grant it belonged to. */
export interface UsedRecord {
  grantId: string;
  clientId: string;
}

export interface TokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
}

/** A client as the admin API lists it, with its live grants. */
export interface ClientView {
  id: string;
  name: string;
  redirectUris: string[];
  authMethod: ClientAuthMethod;
  createdAt: number;
  lastUsedAt: number | null;
  grants: {
    role: OAuthRole;
    permissions?: TokenPermission[];
    access?: string[];
    approvedBy: string;
    createdAt: number;
    expiresAt: number;
  }[];
}

/** Context shared by the public OAuth endpoints. */
export interface OAuthDeps {
  /** Live daemon configuration and services. */
  ctx: ModuleContext;
  /** OAuth client and grant storage. */
  store: OAuthStore;
}

/** An OAuth endpoint before the shared CORS and error handling. */
export type OAuthHandler = (
  deps: OAuthDeps,
  request: FastifyRequest,
  reply: FastifyReply
) => Promise<unknown>;
