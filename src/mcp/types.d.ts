import type { IncomingMessage, ServerResponse } from 'node:http';

import type {
  ElicitRequestFormParams,
  ElicitResult,
} from '@modelcontextprotocol/sdk/types.js';
import type { Logger } from 'pino';
import type { z } from 'zod';

import type { Auth } from '#api/types.d.ts';
import type { ModuleContext } from '#src/types.d.ts';

/**
 * `read`: the read roles (admin, operator, orchestrator, observer).
 * `worker`: the read roles plus agents, for what a job's agent may read:
 * the board, and its own job and requests (the tool enforces "own").
 * `agent`: roles that may ask things of humans and the orchestrator (admin,
 * orchestrator, agent). `orchestrator`: the orchestrator's own bookkeeping
 * (admin, orchestrator). `observe`: what people's clients read beyond that
 * (admin, operator, observer), kept out of the orchestrator's list.
 * `steer`: steering the queue and answering requests (admin, orchestrator,
 * operator). `operate`: what people do by hand, never Vespiary's agents
 * (admin, operator). `admin`: admins only. `own` and `ask` are `worker` and
 * `agent` plus remote runner sessions, limited to their own requests (`ask`
 * also lets an operator post); `runner` is the tools only runner sessions
 * use (docs/runners.md#sessions-and-mcp).
 */
export type Access =
  | 'read'
  | 'worker'
  | 'own'
  | 'agent'
  | 'ask'
  | 'runner'
  | 'orchestrator'
  | 'observe'
  | 'steer'
  | 'operate'
  | 'admin';

/** Who the MCP client says it is: `clientInfo`, or its user agent. */
export interface McpClient {
  name: string;
  version?: string;
}

/** Asks the person at the client through a form elicitation. */
export type Elicit = (params: ElicitRequestFormParams) => Promise<ElicitResult>;

export interface ToolCall {
  ctx: ModuleContext;
  services: ModuleContext['services'];
  auth: Auth;
  /** Who acts, who asks, and the token it is done with. */
  actor: { by: string; principal?: string; tokenId?: string };
  log: Logger;
  /** The client, when it told us. */
  client?: McpClient | null;
  /** Set when the client can ask its user (a session with elicitation). */
  elicit?: Elicit | null;
}

export interface ToolResult {
  /** A concise, model-friendly summary. */
  text: string;
  /** The structured result (MCP `structuredContent`). */
  data: Record<string, unknown>;
}

export interface ToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** How a tool presents itself in `tools/list`. */
export interface ToolView {
  description: string;
  input: z.ZodObject;
}

export interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  access: Access;
  input: z.ZodObject;
  annotations: ToolAnnotations;
  /**
   * How a destructive call is confirmed for people's own clients: `ask`
   * through elicitation, else an approval.
   */
  confirm?: 'ask';
  /**
   * What Vespiary's agents see instead of `description` and `input`, when
   * people's confirmation fields mean nothing to them (they act at once, or
   * through their own approval).
   */
  agentView?: ToolView;
  run: (args: any, call: ToolCall) => Promise<ToolResult>;
}

/**
 * Tool registration with the handler's arguments inferred from its schema.
 * Invoke through the MCP server so it validates the input before dispatch.
 */
export type TypedToolDefinition<S extends z.ZodObject> = Omit<
  ToolDefinition,
  'input' | 'run'
> & {
  input: S;
  run: (args: z.output<S>, call: ToolCall) => Promise<ToolResult>;
};

export interface McpSession {
  id: string;
  /** The token or actor the session belongs to; no one else may use it. */
  owner: string;
  role: Auth['role'];
  client: McpClient | null;
  lastSeen: number;
  handle(
    request: IncomingMessage,
    response: ServerResponse,
    body?: unknown
  ): Promise<void>;
  close(): Promise<void>;
}

export interface McpSessions {
  get(id: string): McpSession | undefined;
  add(session: McpSession): void;
  remove(id: string): void;
  /** Ends sessions idle past the limit. */
  endIdle(now: number): Promise<void>;
  /**
   * Ends idle sessions, then makes room for one more of `owner`: its own
   * oldest past its share, then, while full, the oldest of whoever holds
   * the most.
   */
  sweep(now: number, owner: string): Promise<void>;
  size(): number;
  closeAll(): Promise<void>;
}
