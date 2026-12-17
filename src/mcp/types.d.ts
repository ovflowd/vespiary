import type { Logger } from 'pino';
import type { z } from 'zod';

import type { Auth } from '#api/types.d.ts';
import type { ModuleContext } from '#src/types.d.ts';

/**
 * `read`: the read roles (admin, orchestrator, observer). `worker`: the read
 * roles plus agents, for what a job's agent may read: the board, and its own
 * job and requests (the tool enforces "own"). `agent`: roles that may ask
 * things of humans and the orchestrator (admin, orchestrator, agent).
 * `orchestrator`: roles that steer the queue and talk for the instance
 * (admin, orchestrator). `own` and `ask` are `worker` and `agent` plus remote
 * runner sessions, limited to their own requests; `runner` is the tools only
 * runner sessions use (docs/runners.md#sessions-and-mcp).
 */
export type Access =
  | 'read'
  | 'worker'
  | 'own'
  | 'agent'
  | 'ask'
  | 'runner'
  | 'orchestrator';

export interface ToolCall {
  ctx: ModuleContext;
  services: ModuleContext['services'];
  auth: Auth;
  actor: { by: string };
  log: Logger;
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

export interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  access: Access;
  input: z.ZodObject;
  annotations?: ToolAnnotations;
  run: (args: any, call: ToolCall) => Promise<ToolResult>;
}
