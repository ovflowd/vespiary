import { z } from 'zod';

import { cleanup, cleanupBody } from '#git/branches/cleanup.mjs';
import { hostDeps } from '#git/host-deps.mjs';
import { effectivePolicy } from '#git/policy.mjs';
import { protectedProjectFields } from '#services/settings-owners.mjs';

import { audit } from './audit.mjs';
import { confirmIfPerson, confirmInput } from './confirm.mjs';
import { defineTool } from './definition.mjs';
import { result } from './result.mjs';
import {
  settingsProject,
  confirmedProject,
  confirmedSettings,
} from './sensitive.mjs';

/** @import { ToolResult } from '../types.d.ts' */
/** @import { ToolCall } from '../types.d.ts' */

const gitPolicyInput = z.strictObject({
  project: z.string().min(1).optional(),
  ...confirmInput,
  set: z.record(z.string(), z.unknown()).optional(),
});

/**
 * @param {any} project - The project, none for the defaults
 * @param {object} set - The policy fields to change
 * @returns {boolean} Whether only an owner may confirm the change
 */
const isForOwners = (project, set) =>
  !project ||
  protectedProjectFields(project, {
    providerOverrides: { ...project.providerOverrides, gitPolicy: set },
  }).length > 0;

export const gitPolicyTools = [
  defineTool({
    name: 'git_policy',
    title: 'Git policy',
    description:
      'Read the effective Git policy. Supply set to patch defaults or replace a named project’s overrides. Empty project overrides restore inheritance.',
    access: 'admin',
    confirm: 'ask',
    input: gitPolicyInput,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
    },
    /**
     * @param {z.output<typeof gitPolicyInput>} args - Optional project and policy fields
     * @param {ToolCall} call - Authenticated administrator
     * @returns {Promise<ToolResult>} The current policy or the confirmation needed to change it.
     */
    async run(args, call) {
      const { services } = call;
      let project = await settingsProject(
        call,
        args.project,
        Boolean(args.set)
      );

      /**
       * Apply only after approval and return the effective policy.
       * @returns {Promise<ToolResult>} The stored policy after applying the patch.
       */
      const act = async () => {
        if (args.set) {
          if (project) {
            // The person may have taken a while to answer. The revision is the
            // condition of the UPDATE that writes all overrides back.
            const current = await services.projects.get(project.id);
            project = await services.projects.update(
              current.id,
              {
                providerOverrides: {
                  ...current.providerOverrides,
                  gitPolicy: args.set,
                },
              },
              { revision: current.revision, check: confirmedProject(call) }
            );
          } else {
            await services.settings.update('gitPolicy', args.set, {
              by: call.actor.by,
              check: confirmedSettings(call),
            });
          }
          await audit(call, 'git.policy.update', project?.id ?? 'defaults', {
            fields: Object.keys(args.set),
          });
        }
        const defaults = await services.settings.get('gitPolicy');
        const policy = effectivePolicy(
          defaults,
          project?.providerOverrides ?? {}
        );
        return result(JSON.stringify(policy), { policy });
      };
      if (!args.set) {
        return act();
      }
      return confirmIfPerson(call, {
        projectId: project?.id,
        owner: isForOwners(project, args.set),
        tool: 'git_policy',
        target: project?.id ?? null,
        summary: `Change Git policy for ${project?.name ?? 'all projects'} to ${JSON.stringify(args.set)}`,
        whole: true,
        args: { id: project?.id ?? null, set: args.set },
        ref: args.approval_ref,
        waitSec: args.wait_sec,
        act,
      });
    },
  }),
  defineTool({
    name: 'git_cleanup',
    title: 'Preview or confirm branch cleanup',
    description:
      'Preview which landed GitHub job branches to delete. Show the plan to the owner before passing its confirm digest to delete those branches.',
    access: 'admin',
    confirm: 'ask',
    input: cleanupBody.extend(confirmInput),
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    },
    /**
     * @param {{ approval_ref?: string; wait_sec: number; project: string; confirm?: string }} args - Repository and optional confirmed digest
     * @param {ToolCall} call - Administrator
     * @returns {Promise<ToolResult>} The lockfile update result or its confirmation requirement.
     */
    async run(args, call) {
      const { confirm } = args;
      const target = await settingsProject(call, args.project, true);
      const project = target?.id ?? args.project;
      const ctx = { ...call.ctx, host: hostDeps(call.ctx) };
      const plan = await cleanup(ctx, { project }, call.actor.by);
      if (!confirm) {
        return result(JSON.stringify(plan), plan);
      }
      if (plan.confirm !== confirm || !plan.remove) {
        return result('Plan changed. Review the new preview.', plan);
      }
      const id = project;
      return confirmIfPerson(call, {
        projectId: id,
        tool: 'git_cleanup',
        target: project,
        summary: `Delete ${plan.remove.length} landed branches in ${project} from plan ${confirm}`,
        args: { project, confirm },
        ref: args.approval_ref,
        waitSec: args.wait_sec,
        /**
         * Rebuild and compare the approved plan.
         * @returns {Promise<ToolResult>} The outcome for the approved lockfile plan.
         */
        act: async () => {
          const applied = await cleanup(
            ctx,
            { project, confirm },
            call.actor.by
          );
          return result(JSON.stringify(applied), applied);
        },
      });
    },
  }),
];
