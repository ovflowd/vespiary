import type { z } from 'zod';

import type { PersonAction } from '#services/models.d.ts';

import type { Role } from '../types.d.ts';

export type HttpMethod =
  | 'GET'
  | 'POST'
  | 'PUT'
  | 'PATCH'
  | 'DELETE'
  | 'OPTIONS';

/** What a successful answer carries. */
export type Produces =
  | 'json'
  | 'sse'
  | 'text'
  | 'markdown'
  | 'binary'
  | 'html'
  | 'prometheus'
  | 'none';

/**
 * One route of the API reference. Every route the daemon registers has one,
 * which `src/api/openapi/__tests__` checks.
 */
export interface Operation {
  method: HttpMethod;
  /** The path as Fastify registers it, such as `/api/v1/jobs/:id`. */
  path: string;
  /** The OpenAPI `operationId`: unique, camelCase. */
  id: string;
  /** The reference section, one of `TAGS`. */
  tag: string;
  /** Whether the route is deprecated. */
  deprecated?: boolean;
  /** A short sentence for the sidebar, without a final period. */
  summary: string;
  /** Markdown with whatever the summary leaves out. */
  description?: string;
  /** Who may call it; empty when no sign-in is needed. */
  roles: readonly Role[];
  /**
   * The person action that also lets a dashboard session in whose role is
   * not listed (`requireAction`): its person may take it in chat.
   */
  action?: PersonAction;
  /**
   * Who else may call it as a person, in words that follow "a person who",
   * such as one of a permission only the built-in groups hold.
   */
  person?: string;
  /**
   * What a dashboard session whose person is limited to some projects gets:
   * `scoped`, only what is about those projects; `whole`, a 403, as it
   * covers every project and cannot be cut to some. Unset when it names no
   * project or job.
   */
  projects?: 'scoped' | 'whole';
  /** Also open without a token to a client on this host (`/metrics`). */
  loopback?: boolean;
  /**
   * Answers only over the unix socket: over TCP even a token of an allowed
   * role is refused (`/environment`).
   */
  socketOnly?: boolean;
  /**
   * Answers only a dashboard session with a person: a token of an allowed
   * role, or the socket, is refused (`/messaging/web/*`).
   */
  sessionOnly?: boolean;
  ownerOnly?: boolean;
  /**
   * Answers only somebody who acts as a person, and the unix socket: a token
   * with a role of its own is refused, an admin's too (`/tasks/planned`).
   */
  personOnly?: boolean;
  /**
   * Refused to every token, whatever its role: the route changes people or
   * how somebody signs in.
   */
  noToken?: boolean;
  /** Also for anybody signed in to the dashboard, for what is their own. */
  own?: boolean;
  params?: z.ZodType;
  query?: z.ZodType;
  /** Request headers the route reads, besides the sign-in's. */
  headers?: readonly HeaderParam[];
  /**
   * The JSON body, `binary` for a raw `application/octet-stream` one, or
   * `none` for a POST, PUT or PATCH that reads no body.
   */
  body?: z.ZodType | 'binary' | 'none';
  /** The body is a form (`application/x-www-form-urlencoded`), not JSON. */
  form?: boolean;
  /** The status of a success, 200 when left out; several when it varies. */
  status?: number | number[];
  /** Error statuses to document explicitly alongside the default error. */
  errors?: readonly number[];
  /** The success statuses that carry no body, besides 204, which never does. */
  empty?: readonly number[];
  /** What a success carries, JSON when left out; several for a choice. */
  produces?: Produces | Produces[];
  /** Errors come in OAuth's shape (RFC 6749 §5.2), not the API's. */
  oauthErrors?: boolean;
  /**
   * Not in the reference: the dashboard's files, the reference itself, and
   * what only a browser or the transport sends.
   */
  hidden?: boolean;
  /** Marks a route whose feature is experimental. */
  experimental?: boolean;
}

/** A request header an operation reads; it is never required. */
export interface HeaderParam {
  name: string;
  description: string;
}

export interface Tag {
  name: string;
  description: string;
}

/** The parts of an OpenAPI 3.1 document this generator writes. */
export interface OpenApiDocument {
  openapi: '3.1.1';
  info: Record<string, unknown>;
  servers: Record<string, unknown>[];
  security: Record<string, string[]>[];
  tags: Record<string, unknown>[];
  /** Redoc's sidebar groups. */
  'x-tagGroups': { name: string; tags: string[] }[];
  paths: Record<string, Record<string, Record<string, unknown>>>;
  components: Record<string, Record<string, unknown>>;
}
