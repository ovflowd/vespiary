import { READ_ROLES } from "../../api/auth/guard.js";

/** @import { z } from 'zod' */
/** @import { Auth, Role } from '../../api/auth/guard.js' */
/** @import { ModuleContext } from '../../modules.js' */
/** @import { Job } from '../../services/job-model.js' */

/**
 * `read`: the read roles (admin, orchestrator, observer). `worker`: the read roles plus agents, for what a job's
 * agent may read: the board, and its own job and requests (the tool enforces "own"). `agent`: roles that may ask
 * things of humans and the orchestrator (admin, orchestrator, agent). `orchestrator`: roles that steer the queue and
 * talk for the instance (admin, orchestrator).
 * @typedef {'read' | 'worker' | 'agent' | 'orchestrator'} Access
 */

/** @type {Record<Access, readonly Role[]>} */
export const ACCESS_ROLES = Object.freeze({
  read: READ_ROLES,
  worker: [...READ_ROLES, "agent"],
  agent: ["admin", "orchestrator", "agent"],
  orchestrator: ["admin", "orchestrator"],
});

/**
 * @param {Access} access
 * @param {Role} role
 */
export const canUse = (access, role) => ACCESS_ROLES[access].includes(role);

/**
 * @typedef {object} ToolCall
 * @property {ModuleContext} ctx
 * @property {ModuleContext['services']} services
 * @property {Auth} auth
 * @property {{ by: string }} actor
 * @property {import('pino').Logger} log
 */

/**
 * @typedef {object} ToolResult
 * @property {string} text                        concise, model-friendly summary
 * @property {Record<string, unknown>} data       structured result (MCP `structuredContent`)
 */

/**
 * @typedef {object} ToolDefinition
 * @property {string} name
 * @property {string} title
 * @property {string} description
 * @property {Access} access
 * @property {z.ZodObject} input
 * @property {{ readOnlyHint?: boolean, destructiveHint?: boolean, idempotentHint?: boolean, openWorldHint?: boolean }} [annotations]
 * @property {(args: any, call: ToolCall) => Promise<ToolResult>} run
 */

/**
 * @template {z.ZodObject} S
 * @param {Omit<ToolDefinition, 'input' | 'run'> & { input: S, run: (args: z.output<S>, call: ToolCall) => Promise<ToolResult> }} definition
 * @returns {ToolDefinition}
 */
export const defineTool = (definition) => definition;

/**
 * @param {string} text
 * @param {Record<string, unknown>} [data]
 * @returns {ToolResult}
 */
export const result = (text, data = {}) => ({ text, data });

/**
 * @param {string | null | undefined} value
 * @param {number} max
 */
export function clip(value, max) {
  const text = value ?? "";
  return text.length <= max ? text : `${text.slice(0, max)} [truncated]`;
}

/**
 * Keeps the end of a long text (logs).
 * @param {string} text
 * @param {number} max
 */
export function clipStart(text, max) {
  return text.length <= max ? text : `[truncated] ${text.slice(text.length - max)}`;
}

/**
 * @param {number | null | undefined} at
 * @param {number} now
 */
export function ago(at, now) {
  if (at === null || at === undefined) return "never";
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 90) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 36) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

/** @param {number | null | undefined} at */
export const isoTime = (at) => (at === null || at === undefined ? null : new Date(at).toISOString());

/**
 * @param {ToolCall} call
 * @param {string} action
 * @param {string | null} target
 * @param {unknown} [data]
 */
export async function audit(call, action, target, data) {
  await call.services.audit.record({ actor: call.auth.actor, via: "mcp", action, target, data });
}

/**
 * Project id → name for rendering job lines.
 * @param {ModuleContext['services']} services
 */
export async function projectNames(services) {
  const projects = await services.projects.list();
  return new Map(projects.map((project) => [project.id, project.name]));
}

/**
 * One line per job: id, state (and queue position), priority, title, project.
 * @param {Omit<Job, 'prompt'>} job
 * @param {Map<string, string>} names
 */
export function jobLine(job, names) {
  const place = job.position === undefined ? job.state : `${job.state} #${job.position}`;
  const project = names.get(job.projectId) ?? job.projectId;
  const node = job.leaseNode && (job.state === "leased" || job.state === "running") ? ` on ${job.leaseNode}` : "";
  return `- ${job.id} [${place}, p${job.priority}] ${clip(job.title, 120)} (${project}${node})`;
}

/**
 * A job without its (potentially huge) prompt, for listings.
 * @param {Job} job
 */
export function jobSummary(job) {
  const { prompt: _prompt, ...rest } = job;
  return rest;
}
