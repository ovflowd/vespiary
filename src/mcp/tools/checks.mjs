import { z } from 'zod';

import { jobFor } from '#api/auth/guard.mjs';
import { proposalInput, proposeChecks } from '#git/check-proposal.mjs';

import { projectFor } from './access.mjs';
import { defineTool } from './definition.mjs';
import { result } from './result.mjs';

/** @import { ToolCall, ToolResult } from '../types.d.ts' */

const proposeChecksInput = proposalInput.extend({
  project: z.string().min(1).max(100).optional().describe('a job’s own'),
});

export const checkTools = [
  defineTool({
    name: 'propose_checks',
    title: 'Propose checks',
    description:
      'Ask an owner to make commands a check of the project: Vespiary then runs them before every commit and every landing, whichever agent did the work. Propose what the written instructions, a memory or a hook configuration ask for, and only what passes. Checks run in a fresh checkout, so give the setup command they need. The project keeps it for every job. If the owner accepts, Vespiary runs them once on the current code and adds them if all pass. Go on with your work: no answer comes back to a job. A job proposes for its own project only.',
    access: 'agent',
    input: proposeChecksInput,
    annotations: { destructiveHint: false, openWorldHint: false },
    /**
     * Runs `propose_checks`.
     *
     * @param {z.output<typeof proposeChecksInput>} args - The proposed checks
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The decision
     */
    async run(args, call) {
      const { auth, ctx } = call;
      const { project: requested, ...input } = args;
      const project = await projectFor(call, requested);
      const approval = await proposeChecks(ctx, project, input, {
        by: auth.actor,
        // Not the person behind a token: owners may accept what their own
        // client proposes, since the yes takes their passkey.
        principal: auth.principal,
        job: jobFor(auth, null) ?? undefined,
      });

      return result(
        `Decision ${approval.ref} asks an owner. Nothing runs before the answer.`,
        { approval }
      );
    },
  }),
];
