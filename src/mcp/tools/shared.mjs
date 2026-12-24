import { jobFor } from '#api/auth/guard.mjs';
import { OAUTH_SCOPE_PREFIX } from '#api/auth/oauth/constants.mjs';
import { readScope } from '#api/auth/scope.mjs';
import { READ_ROLES } from '#api/constants.mjs';
import { forbidden, invalid } from '#core/errors.mjs';
import { namesById } from '#core/text.mjs';
import {
  describeRights,
  effectivePermissions,
} from '#services/permissions.mjs';

/** @import { z } from 'zod' */
/** @import { Auth, Role } from '#api/types.d.ts' */
/** @import { Job, Membership, Person, PersonPermissions, Project } from '#services/types.d.ts' */
/**
 * @import {
 *   Access,
 *   McpClient,
 *   ToolCall,
 *   ToolDefinition,
 *   ToolResult,
 * } from '../types.d.ts'
 */

/** @type {Record<Access, readonly Role[]>} */
export const ACCESS_ROLES = Object.freeze({
  read: READ_ROLES,
  worker: [...READ_ROLES, 'agent'],
  own: [...READ_ROLES, 'agent', 'runner'],
  agent: ['admin', 'orchestrator', 'agent'],
  ask: ['admin', 'orchestrator', 'agent', 'runner', 'operator'],
  runner: ['runner'],
  orchestrator: ['admin', 'orchestrator'],
  observe: ['admin', 'operator', 'observer'],
  steer: ['admin', 'orchestrator', 'operator'],
  operate: ['admin', 'operator'],
  admin: ['admin'],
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
 * The OAuth client a caller's token was issued to.
 *
 * @param {Pick<Auth, 'scope'>} auth - The caller
 * @returns {string | null} The client id, or null for any other caller
 */
const oauthClientOf = auth =>
  auth.scope?.startsWith(OAUTH_SCOPE_PREFIX)
    ? auth.scope.slice(OAUTH_SCOPE_PREFIX.length)
    : null;

/**
 * Who called, for an audit entry: the MCP client when it is known (its
 * `clientInfo` in a session, else its user agent), and the OAuth client id
 * its token was issued to, since names are the clients' own word.
 *
 * @param {Pick<Auth, 'scope'>} auth - The caller
 * @param {McpClient | null | undefined} client - The client
 * @returns {Record<string, unknown>} The fields to add, possibly none
 */
export const callerData = (auth, client) => {
  const oauthClient = oauthClientOf(auth);

  return {
    ...(client ? { client } : {}),
    ...(oauthClient ? { oauthClient } : {}),
  };
};

/**
 * Records what a tool did in the audit log, with the client that did it.
 *
 * @param {ToolCall} call - The caller and the services
 * @param {string} action - The audited action
 * @param {string | null} target - What it acted on
 * @param {Record<string, unknown>} [data] - Details
 * @returns {Promise<void>}
 */
export const audit = async (call, action, target, data) => {
  const caller = callerData(call.auth, call.client);

  await call.services.audit.record({
    actor: call.auth.actor,
    actorPersonId: call.auth.personId,
    tokenId: call.auth.tokenId,
    via: 'mcp',
    action,
    target,
    data: Object.keys(caller).length > 0 ? { ...data, ...caller } : data,
  });
};

/**
 * The project a caller asks something for. A job may only ask for its own.
 *
 * @param {ToolCall} call - Scoped caller
 * @param {string | undefined} requested - The project named, which only a job
 * may leave out
 * @returns {Promise<Project>} The project
 */
export const projectFor = async ({ services, auth }, requested) => {
  const jobId = jobFor(auth, null);
  if (jobId) {
    const job = await services.jobs.get(jobId);
    if (requested && requested !== job.projectId) {
      throw forbidden('This token cannot ask for that project');
    }
    return services.projects.get(job.projectId);
  }
  if (auth.role === 'agent') {
    throw forbidden('A job-scoped token is required');
  }
  if (!requested) {
    throw invalid('Name the project');
  }
  const project = await services.projects.get(requested);
  const visible = await readScope(services, auth);
  if (visible && !visible.includes(project.id)) {
    throw forbidden('This token cannot ask for that project');
  }
  return project;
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
  const { prompt: _prompt, links: _links, ...rest } = job;

  return rest;
};

/**
 * What the orchestrator may know about a person, from Vespiary's records and
 * never from what a message says: name, aliases, roles, the description an
 * admin wrote and the permissions in force, in all and group by group.
 *
 * @param {Person} person - The person
 * @returns {SenderView} The view
 */
export const senderView = person => {
  const { custom: _custom, ...permissions } = effectivePermissions(person);

  return {
    id: person.id,
    name: person.name,
    aliases: person.aliases,
    roles: person.roles,
    description: person.description,
    permissions,
    groups: person.groups,
  };
};

/**
 * A sender view as one line.
 *
 * @param {SenderView} sender - The view
 * @returns {string} Name, aliases, roles, permissions and description
 */
export const senderLine = sender => {
  const aliases = sender.aliases.length
    ? ` (aka ${sender.aliases.join(', ')})`
    : '';
  const about = sender.description
    ? `; about: ${clip(sender.description, 500)}`
    : '';

  return (
    `${sender.name}${aliases}: ${sender.roles.join(', ')}; may ` +
    `${describeRights(sender)}${about}`
  );
};

/**
 * @typedef {object} SenderView
 * @property {string} id - Person id
 * @property {string} name - Name
 * @property {string[]} aliases - Other names
 * @property {string[]} roles - Roles
 * @property {string} description - What an admin wrote about them
 * @property {PersonPermissions} permissions - What they may do, added up
 * @property {Membership[]} groups - What they may do, and in which projects
 */
