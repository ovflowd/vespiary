import { MCP_ROLES, READ_ROLES } from '../constants.mjs';

/**
 * Who may call a route, as the operations list them. The guards in
 * `src/api/auth/guard.mjs` and `src/cluster/binding.mjs` decide; the access
 * test in `__tests__/access.test.mjs` checks that these say the same.
 */

/** No sign-in at all. */
export const PUBLIC = /** @type {const} */ ([]);

/** `requireRead()`: the read roles. */
export const READ = READ_ROLES;

/** `requireAdmin()`: the unix socket, a passkey session or an admin token. */
export const ADMIN = /** @type {const} */ (['admin']);

/** `requireRole('orchestrator')`. */
export const ORCHESTRATOR = /** @type {const} */ (['admin', 'orchestrator']);

/** `requireRole('agent')`: a job's own token. */
export const AGENT = /** @type {const} */ (['admin', 'agent']);

/** `requireRole('orchestrator', 'agent')`. */
export const ORCHESTRATOR_OR_AGENT = /** @type {const} */ ([
  'admin',
  'orchestrator',
  'agent',
]);

/** `requireReadOrOwnJob()`: the read roles, or the job's own agent token. */
export const READ_OR_OWN_JOB = /** @type {const} */ ([...READ_ROLES, 'agent']);

/** `requireNode()`: a node token, and never on a satellite. */
export const NODE = /** @type {const} */ (['node']);

/** `requireRole('node', ...READ_ROLES)`. */
export const NODE_OR_READ = /** @type {const} */ (['node', ...READ_ROLES]);

/** The MCP server's roles: every role but `node`. */
export const MCP = MCP_ROLES;
