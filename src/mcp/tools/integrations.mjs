import { z } from 'zod';

import { jobFor } from '#api/auth/guard.mjs';
import { readScope } from '#api/auth/scope.mjs';
import { forbidden, invalid } from '#core/errors.mjs';
import { resolveProject } from '#git/grant.mjs';
import { INTEGRATION_GROUPS } from '#integrations/constants.mjs';
import { listIntegrations, visibleTo } from '#integrations/registry.mjs';
import { capability, level } from '#src/githosts/catalogue.mjs';
import { requestPermission } from '#src/githosts/requests.mjs';

import { defineTool, result } from './shared.mjs';

/** @import { Integration } from '#integrations/types.d.ts' */

/**
 * One line describing an integration.
 *
 * @param {Integration} item - The integration
 * @returns {string} Its id, kind, name, status, detail and users
 */
const line = item =>
  `- ${item.id} (${item.kind}) ${item.name}: ${item.status}` +
  `${item.detail ? `, ${item.detail}` : ''}` +
  `${item.usedBy > 0 ? `; used by ${item.users.map(user => `${user.kind} ${user.name}`).join(', ')}` : ''}`;

/**
 * Limit job requests to the repository the job is running in.
 * @param {import('../types.d.ts').ToolCall} call - Scoped caller
 * @param {string|undefined} requested - Named project for orchestrators
 * @returns {Promise<import('#services/types.d.ts').Project>} Resolved project
 */
const requestProject = async ({ services, auth }, requested) => {
  const jobId = jobFor(auth, null);
  if (jobId) {
    const job = await services.jobs.get(jobId);
    if (requested && requested !== job.projectId) {
      throw forbidden('This token cannot request access for that project');
    }
    return services.projects.get(job.projectId);
  }
  if (auth.role === 'agent') {
    throw forbidden('A job-scoped token is required');
  }
  if (!requested) {
    throw invalid('Specify the project needing access');
  }
  const project = await services.projects.get(requested);
  const visible = await readScope(services, auth);
  if (visible && !visible.includes(project.id)) {
    throw forbidden('This token cannot request access for that project');
  }
  return project;
};

export const integrationTools = [
  defineTool({
    name: 'request_permission',
    title: 'Request a git host permission',
    description:
      'Notify administrators that this project’s git host connection needs a permission. Jobs use their own project. Never include a credential.',
    access: 'agent',
    input: z.strictObject({
      capability,
      access: level.default('read'),
      reason: z.string().trim().min(1).max(500),
      project: z.string().min(1).max(100).optional(),
    }),
    annotations: { destructiveHint: false, openWorldHint: false },
    /**
     * Raise a request for the scoped repository.
     * @param args - Requested feature and reason
     * @param call - Authenticated caller
     */
    async run(args, call) {
      const { services } = call;
      const project = await requestProject(call, args.project);
      const { account, repo } = await resolveProject(services, project);
      if (!account?.connection || !repo || account.host !== repo.host) {
        throw invalid(
          'This project has no git host connection with permission settings'
        );
      }
      await requestPermission(services.git, account.id, {
        group: args.capability,
        access: args.access,
        now: call.ctx.clock.now(),
      });
      await services.audit.record({
        actor: call.actor.by,
        via: 'mcp',
        action: 'git.account.permission-request',
        target: account.id,
        data: {
          project: project.id,
          capability: args.capability,
          access: args.access,
        },
      });
      return result(
        'An administrator can re-authorize the git host connection in Integrations.',
        { requested: true }
      );
    },
  }),
  defineTool({
    name: 'list_integrations',
    title: 'Integrations',
    description:
      'What Vespiary is connected to: provider accounts and local models (agent), git accounts (git), SFTP, SCP and ' +
      'Samba remotes (file), GitHub Actions runner pools (ci, admins only) and chat channels (chat), each with its status (ok, ' +
      'failing, needs_pairing, needs_setup, untested, disabled; the needs_ ones are a step left for a human, not an error) and ' +
      'what uses it. Read-only, never a secret; humans connect and test them.',
    access: 'read',
    input: z.strictObject({
      group: z.enum(INTEGRATION_GROUPS).optional().describe('only this group'),
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
    /**
     * Runs `list_integrations`.
     *
     * @param args - The validated input
     * @param call - The caller, its context and the services
     * @returns The text and structured result
     */
    async run(args, call) {
      const all = await listIntegrations(call.services, {
        group: args.group,
        now: call.ctx.clock.now(),
      });
      const integrations = visibleTo(all, call.auth.role);

      return result(integrations.map(line).join('\n') || 'No integrations.', {
        integrations,
      });
    },
  }),
];
