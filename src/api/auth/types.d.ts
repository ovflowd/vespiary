import type { FastifyReply, FastifyRequest } from 'fastify';

import type { Settings } from '#config/types.d.ts';
import type { Clock } from '#core/types.d.ts';
import type { Services } from '#services/types.d.ts';
import type { ModuleContext } from '#src/types.d.ts';

/** Authentication inputs provided by the API to each request. */
export interface AuthDeps {
  /** Live services for resolving tokens and sessions. */
  services: Services;
  /** Whether the request came through the local Unix socket. */
  isSocket: boolean;
  /** Reads the current session lifetime in milliseconds. */
  sessionTtlMs: () => Promise<number>;
}

/** Fastify guard that may refuse a request before the body is read. */
export type PreHandler = (request: FastifyRequest) => Promise<void>;

export interface RelyingParty {
  /** The WebAuthn RP ID (a host name, never an IP address). */
  rpId: string;
  /** The origins a ceremony may complete on. */
  origins: string[];
  /** The origin this request came from. */
  origin: string;
}

export interface SessionCookie {
  request: FastifyRequest;
  sessionId: string;
  /** What the page sends beside the cookie, and in addresses it loads. */
  keys: { key: string; view: string };
  ttlMs: number;
  /** `dashboard.origins`, for a request that sends no `Origin`. */
  origins?: string[];
}

export interface PublicSite {
  publicUrl: string | null;
  origins: string[];
  port: number;
}

export type CeremonyPurpose = 'setup' | 'invite' | 'session';

export interface Ceremony {
  /** `confirm` renews the session it was started in, and signs nobody in. */
  kind: 'register' | 'login' | 'confirm';
  challenge: string;
  rpId: string;
  origins: string[];
  purpose: CeremonyPurpose | null;
  /** The setup or invite code, re-checked when the ceremony completes. */
  secret: string | null;
  label: string | null;
  /** The session a confirmation is for. */
  sessionKey?: string;
  /** Whose passkey a registration adds: an id, or the owner to add. */
  person?: import('#services/types.d.ts').PersonTarget | null;
  expiresAt: number;
}

export interface FailureThrottleOptions {
  clock: Clock;
  /** Failures per client within the window. */
  limit?: number;
  /** Failures of all clients together within the window. */
  totalLimit?: number;
  windowMs?: number;
  /** Clients remembered at most, the least recently failed going first. */
  maxClients?: number;
  /** What is counted, for the error message. */
  what?: string;
}

export interface FailureThrottle {
  /** Throws E_RATE_LIMITED while the client, or all together, hit the cap. */
  check(key: string): void;
  /** Counts a failure. What it returns takes it back. */
  fail(key: string): () => void;
  reset(): void;
}

export interface CeremonyStore {
  begin(ceremony: Omit<Ceremony, 'expiresAt'>): Promise<string>;
  take(id: string, kind: Ceremony['kind']): Promise<Ceremony | null>;
}

export type AuthContext = ModuleContext & {
  ceremonies: CeremonyStore;
  setupThrottle: FailureThrottle;
  /** The dashboard settings section. */
  dashboardSettings(): Promise<Settings['dashboard']>;
  sessionTtlMs(): Promise<number>;
  /** Throws unless the setup code is right; counts wrong guesses. */
  checkSetupCode(request: FastifyRequest, code: string): Promise<void>;
  /** Starts a session for a passkey and returns its expiry. */
  startSession(
    request: FastifyRequest,
    reply: FastifyReply,
    credentialId: string
  ): Promise<number>;
};
