import { READ_ROLES } from '#api/constants.mjs';
import { namesById } from '#core/text.mjs';

/** @import { z } from 'zod' */
/** @import { Role } from '#api/types.d.ts' */
/** @import { Job } from '#services/types.d.ts' */
/**
 * @import {
 *   Access,
 *   ToolCall,
 *   ToolDefinition,
 *   ToolResult,
 * } from '../types.d.ts'
 */

/** @type {Record<Access, readonly Role[]>} */
export const ACCESS_ROLES = Object.freeze({
  read: READ_ROLES,
  worker: [...READ_ROLES, 'agent'],
  agent: ['admin', 'orchestrator', 'agent'],
  orchestrator: ['admin', 'orchestrator'],
});

/**
 * Whether a role may use a tool of an access class.
 *
 * @param {Access} access - The tool's access class
 * @param {Role} role - The caller's role
 * @returns {boolean} True when allowed
 */
export const canUse = (access, role) => ACCESS_ROLES[access].includes(role);

/**
 * Types a tool's `run` arguments by its input schema.
 *
 * @template {z.ZodObject} S
 * @param
 * {Omit<ToolDefinition, 'input' | 'run'> & { input: S, run: (args: z.output<S>, call: ToolCall) => Promise<ToolResult> }}
 * definition - The tool
 * @returns {ToolDefinition} The same tool
 */
export const defineTool = definition => definition;

/**
 * A tool result.
 *
 * @param {string} text - The model-friendly summary
 * @param {Record<string, unknown>} [data] - The structured result
 * @returns {ToolResult} The result
 */
export const result = (text, data = {}) => ({ text, data });

/**
 * Cuts a text to a length, marking the cut.
 *
 * @param {string | null | undefined} value - The text
 * @param {number} max - The most characters to keep
 * @returns {string} The text, or its start and `[truncated]`
 */
export const clip = (value, max) => {
  const text = value ?? '';

  return text.length <= max ? text : `${text.slice(0, max)} [truncated]`;
};

/**
 * Keeps the end of a long text (logs).
 *
 * @param {string} text - The text
 * @param {number} max - The most characters to keep
 * @returns {string} The text, or `[truncated]` and its end
 */
export const clipStart = (text, max) =>
  text.length <= max ? text : `[truncated] ${text.slice(text.length - max)}`;

/**
 * A time as an ISO string.
 *
 * @param {number | null | undefined} at - The time in ms
 * @returns {string | null} The ISO string, or null
 */
export const isoTime = at =>
  at === null || at === undefined ? null : new Date(at).toISOString();

/**
 * Records what a tool did in the audit log.
 *
 * @param {ToolCall} call - The caller and the services
 * @param {string} action - The audited action
 * @param {string | null} target - What it acted on
 * @param {unknown} [data] - Details
 * @returns {Promise<void>}
 */
export const audit = async (call, action, target, data) => {
  await call.services.audit.record({
    actor: call.auth.actor,
    via: 'mcp',
    action,
    target,
    data,
  });
};

/**
 * Project names by id, for rendering job lines.
 *
 * @param {ToolCall['services']} services - The service layer
 * @returns {Promise<Map<string, string>>} The names
 */
export const projectNames = async services => {
  const projects = await services.projects.list();

  return namesById(projects);
};

/**
 * One line per job: id, state (and queue position), priority, title, project.
 *
 * @param {Omit<Job, 'prompt'>} job - The job
 * @param {Map<string, string>} names - Project names by id
 * @returns {string} The line
 */
export const jobLine = (job, names) => {
  const place =
    job.position === undefined ? job.state : `${job.state} #${job.position}`;
  const project = names.get(job.projectId) ?? job.projectId;
  const held = job.state === 'leased' || job.state === 'running';
  const node = job.leaseNode && held ? ` on ${job.leaseNode}` : '';

  return `- ${job.id} [${place}, p${job.priority}] ${clip(job.title, 120)} (${project}${node})`;
};

/**
 * A job without its (potentially huge) prompt, for listings.
 *
 * @param {Job} job - The job
 * @returns {Omit<Job, 'prompt'>} The job without its prompt
 */
export const jobSummary = job => {
  const { prompt: _prompt, ...rest } = job;

  return rest;
};
