import { z } from 'zod';

import { invalid } from '#core/errors.mjs';
import { resolveProject } from '#git/grant.mjs';
import { INTEGRATION_GROUPS } from '#integrations/constants.mjs';
import { listIntegrations, visibleTo } from '#integrations/registry.mjs';
import { proposalInput, proposeChannel } from '#messaging/channel-proposal.mjs';
import { capability, level } from '#src/githosts/catalogue.mjs';
import { requestPermission } from '#src/githosts/requests.mjs';

import { projectFor } from './access.mjs';
import { audit } from './audit.mjs';
import { defineTool } from './definition.mjs';
import { result } from './result.mjs';

/** @import { ToolCall, ToolResult } from '../types.d.ts' */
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

const requestPermissionInput = z.strictObject({
  capability,
  access: level.default('read'),
  reason: z.string().trim().min(1).max(500),
  project: z.string().min(1).max(100).optional(),
});

export const integrationTools = [
  defineTool({
    name: 'request_permission',
    title: 'Request a git host permission',
    description:
      'Notify administrators that this project’s git host connection needs a permission. Jobs use their own project. Never include a credential.',
    access: 'agent',
    input: requestPermissionInput,
    annotations: { destructiveHint: false, openWorldHint: false },
    /**
     * Raise a request for the scoped repository.
     * @param {z.output<typeof requestPermissionInput>} args - Requested feature and reason
     * @param {ToolCall} call - Authenticated caller
     * @returns {Promise<ToolResult>} The request outcome for the caller’s repository scope.
     */
    async run(args, call) {
      const { services } = call;
      const project = await projectFor(call, args.project);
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
      await audit(call, 'git.account.permission-request', account.id, {
        project: project.id,
        capability: args.capability,
        access: args.access,
      });
      return result(
        'An administrator can re-authorize the git host connection in Integrations.',
        { requested: true }
      );
    },
  }),
  defineTool({
    name: 'propose_channel',
    title: 'Propose a chat channel',
    description:
      'Prepare a new chat channel, or a change to one, for an owner. Vespiary files a decision that opens the filled-in form. The owner checks it, enters any credential and saves. Give only what you want to set. Never ask for or include a credential. The orchestrator is woken with the answer; other clients read it with approvals_pending and the ref. list_integrations then shows if the channel works.',
    access: 'steer',
    input: proposalInput,
    annotations: { destructiveHint: false, openWorldHint: true },
    /**
     * Runs `propose_channel`.
     *
     * @param {z.output<typeof proposalInput>} args - The proposed channel
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The decision
     */
    async run(args, call) {
      const approval = await proposeChannel(call.services, args, call.actor);
      return result(`Decision ${approval.ref} is waiting in Approvals.`, {
        approval,
      });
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
     * @param {{ group?: "agent" | "chat" | "ci" | "file" | "git" }} args - The validated input
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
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
