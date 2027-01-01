import type { IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';

import type { SensitiveAction, SensitiveLine } from '#access/sensitive.mjs';
import type {
  Membership,
  Person,
  PersonAction,
  PersonPermissions,
} from '#services/types.d.ts';
import type { ModuleContext } from '#src/types.d.ts';

import type { ROLES } from './constants.mjs';

declare module 'fastify' {
  interface FastifyContextConfig {
    /**
     * What a session cookie needs here besides the page's key in its header,
     * for what a browser loads by itself: `view`, the key that only reads in
     * the address, or `cookie`, nothing more.
     */
    sessionProof?: 'view' | 'cookie';
    /**
     * For the cap on requests in progress: how many a body holds, and whether
     * the route counts its work itself (`src/api/in-progress.mjs`).
     */
    inProgress?: { weigh?: (body: unknown) => number; ownWork?: boolean };
  }

  interface FastifyRequest {
    auth: Auth | null;
    isSocket: boolean;
    /**
     * Counts a request whose answer stays open as a stream of its caller, which
     * throws `E_RATE_LIMITED` when the caller has its most.
     */
    countAsStream?: () => void;
  }

  interface FastifyInstance {
    /** Who takes a connection upgrade on the TCP listener, by exact path. */
    upgrades: Map<string, UpgradeHandler>;
    /** Lets one other machine in, over a unix socket of its own. */
    openEntrance(path: string, name: string): Promise<Entrance>;
    /** What each caller has under way. */
    inProgress: InProgress;
  }
}

/** The counts of requests in progress, per caller. */
export interface InProgress {
  /** Whether a caller has room for more. */
  fits(key: string, add: number): boolean;
  /** Counts answers to come, until the function returned is called. */
  answer(key: string, add: number): () => void;
  /** Counts work under way, until the function returned is called. */
  work(key: string, add?: number): () => void;
  /** Counts an event stream, or nothing when the caller has its most. */
  stream(key: string): (() => void) | undefined;
}

/** Where one other machine gets in. */
export interface Entrance {
  close(): Promise<void>;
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
  /** What stays the same when a confirmation gives the session a new id. */
  sessionKey?: string;
  /** When a passkey last signed this session in or confirmed in it. */
  authenticatedAt?: number;
  /** The last time that confirmation counts at, under the window now. */
  confirmedUntil?: number;
  /** The window now: `dashboard.confirmationMinutes`. */
  confirmationMinutes?: number;
  credentialId?: string | null;
  /** The passkey that last confirmed in the session. An approval keeps it. */
  confirmedWith?: string | null;
  /** The person whose passkey started a web session. */
  personId?: string | null;
  personName?: string | null;
  /**
   * That person's rights, which decide what a web session may do
   * (`src/api/auth/rights.mjs`).
   */
  personRoles?: readonly string[];
  personPermissions?: PersonPermissions | null;
  personGroups?: Membership[];
  /**
   * The switches of a narrowed token. Its rights above are only those of the
   * switches that count on what it calls.
   */
  boxes?: readonly string[];
  /** Those that count on the route or tool being answered. */
  lent?: readonly string[];
  /** The tag they were picked by, to pick them again from a newer token. */
  tag?: import('#access/tags.mjs').Tag;
  /** Its person with every right, which the switches that count cut. */
  holder?: Person;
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
  /**
   * The groups `actions` and `projects` add up, each with its own. None for
   * a caller that is no person.
   */
  groups: Membership[];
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

/** Where a stream's events go: its response, or the dashboard's socket. */
export interface StreamOutput {
  start(): void;
  send(event: SseEvent): boolean;
  comment(text: string): void;
  closed(): boolean;
  ready(): boolean;
  /** The stream closed. */
  stop(): void;
}

/** A route the dashboard's socket runs: to let the page in, or for a stream. */
export interface LiveCall {
  /** The page's session, noted by `GET /live` once it lets it in. */
  auth?: Auth;
  output?: (lifecycle: {
    close: () => void;
    ended: () => boolean;
  }) => StreamOutput;
}

export type UpgradeHandler = (
  req: IncomingMessage,
  socket: Socket,
  head: Buffer
) => void;

/** One stream on the dashboard's socket. */
export interface LiveChannel {
  id: number;
  /**
   * Frames that wait for their turn and their bytes, a large one in pieces that
   * say whether they are its `last`.
   */
  queue: { text: string; bytes: number; last?: boolean }[];
  waiting: number;
  /** Whether the route opened a stream, rather than answering. */
  opened: boolean;
  done: boolean;
  /** Ends the route's stream, once it opened one. */
  close?: () => void;
}

/** The socket of one dashboard page. */
export interface LiveConnection {
  ws: WebSocket;
  /** What its streams' requests carry, as the upgrade did. */
  headers: Record<string, string>;
  ip: string;
  sessionHash: string;
  /** In the order they get their turn. */
  channels: Map<number, LiveChannel>;
  /** The highest stream id so far. */
  lastId: number;
  /** How many routes run now to open a stream. */
  opening: number;
  /** The bytes that wait in all channels. */
  waiting: number;
  /** The bytes of its streams it was sent, and those the page has read. */
  sent: number;
  read: number;
  /** How many of them may be under way. */
  window: number;
  /**
   * The pings it has not answered, oldest first: what was `sent` before each,
   * how much of that was under way then, and when.
   */
  pings: { id: string; sent: number; ahead: number; at: number }[];
  /** The heartbeats since its last answer. */
  missed: number;
  open: boolean;
  /** Stops watching the session. */
  release: () => void;
}

export interface LiveHub {
  handleUpgrade: UpgradeHandler;
  close(): void;
}

/** A registered route, as Fastify's `onRoute` hook saw it. */
export interface RouteEntry {
  /** Its methods; a GET route's automatic HEAD is an entry of its own. */
  method: string[];
  url: string;
  /** The lines of the list of sensitive actions it names, if any. */
  sensitive?: readonly SensitiveLine[];
  /** No token may call it. */
  noToken?: boolean;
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

export type RouteContext = ModuleContext & { streams: Set<SseStream> };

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
  /** The largest body this route reads, in bytes. */
  bodyLimit?: number;
  /**
   * It changes people, groups, identities, invites or passkeys, or who can
   * sign in: no token may call it (`src/access/no-token.mjs`).
   */
  noToken?: boolean;
  /**
   * For a route on the list of sensitive actions
   * (`src/access/sensitive.mjs`): its lines, and what this request would do.
   * The action is null for a request that does nothing on the list. A route
   * without one checks inside the write, where it compares old and new.
   */
  sensitive?: {
    lines: readonly SensitiveLine[];
    action?: (
      ctx: C,
      request: FastifyRequest
    ) => SensitiveAction | null | Promise<SensitiveAction | null>;
  };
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

/** Finished JSON of slow pages, for routes only (`page-cache.mjs`). */
export interface PageCache {
  cached(
    page: string,
    scope: readonly string[] | null,
    params: Record<string, string | undefined>,
    compute: () => Promise<Record<string, unknown>>
  ): Promise<string>;
}
