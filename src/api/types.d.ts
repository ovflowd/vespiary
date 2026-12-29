import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import type { PersonAction, PersonPermissions } from '#services/models.d.ts';
import type { Module, ModuleContext } from '#src/types.d.ts';

import type { ROLES } from './constants.mjs';

declare module 'fastify' {
  interface FastifyRequest {
    auth: Auth | null;
    isSocket: boolean;
  }
}

export type Role = (typeof ROLES)[number];

export interface Auth {
  role: Role;
  /** A stable label for audit rows and `created_by`. */
  actor: string;
  via: 'socket' | 'token' | 'web';
  tokenId?: string;
  principal?: string;
  ownerId?: string | null;
  /** The token scope, e.g. `job:<id>`. */
  scope?: string | null;
  sessionHash?: string;
  authenticatedAt?: number;
  credentialId?: string | null;
  /** The person whose passkey started a web session. */
  personId?: string | null;
  personName?: string | null;
  /**
   * That person's roles and own permissions, which decide what a web session
   * may do (`src/api/auth/rights.mjs`).
   */
  personRoles?: readonly string[];
  personPermissions?: PersonPermissions | null;
}

/** What a caller may do on the dashboard, as `GET /auth/state` tells it. */
export interface Rights {
  /** Everything: an owner's session, the socket, an admin token. */
  admin: boolean;
  /** The person actions it may take: `request`, `queue`, `approve`, `ask`. */
  actions: PersonAction[];
  /**
   * The projects those actions are limited to, by id or name; null for all.
   * `GET /auth/state` names each project by both.
   */
  projects: string[] | null;
}

export interface SseEvent {
  id?: number | string;
  event?: string;
  data: unknown;
}

export interface SseStream {
  /** Sends an event; false once closed or when the socket buffer is full. */
  send(event: SseEvent): boolean;
  comment(text: string): void;
  close(): void;
  /** Runs `listener` when the stream closes (at once when already closed). */
  onClose(listener: () => void): void;
  closed(): boolean;
  ready(): boolean;
}

/** A registered route, as Fastify's `onRoute` hook saw it. */
export interface RouteEntry {
  /** Its methods; a GET route's automatic HEAD is an entry of its own. */
  method: string[];
  url: string;
}

export interface ApiServer {
  app: FastifyInstance;
  /** Every route, in the order they were registered. */
  routes: RouteEntry[];
  /** `fd`: a listening socket systemd passed (vespiary.socket). */
  listen(options?: {
    fd?: number;
  }): Promise<{ url: string; host: string; port: number; socket: string }>;
  close(): Promise<void>;
  streams: Set<SseStream>;
}

export type RouteContext = ModuleContext & {
  streams: Set<SseStream>;
  messagingHub?: Module['hub'];
};

export type RouteHandler<C> = (
  ctx: C,
  request: FastifyRequest,
  reply: FastifyReply
) => unknown;

export interface RouteSpec<C = RouteContext> {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  url: string;
  /** Checks the caller. Runs before the body is read (`registerGuards`). */
  preHandler?: (request: FastifyRequest) => Promise<void>;
  config?: Record<string, unknown>;
  handler: RouteHandler<C>;
}

export interface AuditEntry {
  action: string;
  target?: string | null;
  data?: unknown;
}

export interface ErrorResponse {
  status: number;
  body: { error: { code: string; message: string; details?: unknown } };
}
