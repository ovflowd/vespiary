import { z } from 'zod';

import { INTEGRATION_GROUPS } from '#integrations/constants.mjs';
import { listIntegrations, visibleTo } from '#integrations/registry.mjs';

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

export const integrationTools = [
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
