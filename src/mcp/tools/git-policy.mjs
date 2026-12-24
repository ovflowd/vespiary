import { z } from 'zod';

import { cleanup, cleanupBody } from '#git/branches/cleanup.mjs';
import { hostDeps } from '#git/host-deps.mjs';
import { effectivePolicy } from '#git/policy.mjs';

import { confirmIfPerson, confirmInput } from './confirm.mjs';
import { confirmedProject, confirmedSettings } from './sensitive.mjs';
import { audit, defineTool, result } from './shared.mjs';

export const gitPolicyTools = [
  defineTool({
    name: 'git_policy',
    title: 'Git policy',
    description:
      'Read the effective Git policy. Supply set to patch defaults or replace a named project’s overrides. Empty project overrides restore inheritance.',
    access: 'admin',
    confirm: 'ask',
    input: z.strictObject({
      project: z.string().min(1).optional(),
      ...confirmInput,
      set: z.record(z.string(), z.unknown()).optional(),
    }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
    },
    /**
     * @param args - Optional project and policy fields
     * @param call - Authenticated administrator
     */
    async run(args, call) {
      const { services, actor } = call;
      /** @type {import('#services/types.d.ts').Project | undefined} */
      let project;
      if (args.project) {
        project = await services.projects.get(args.project);
      }
      const id = project?.id ?? null;
      /** Apply only after approval and return the effective policy. */
      const act = async () => {
        if (args.set) {
          if (project) {
            project = await services.projects.update(
              project.id,
              {
                providerOverrides: {
                  ...project.providerOverrides,
                  gitPolicy: args.set,
                },
              },
              { check: confirmedProject(call) }
            );
          } else {
            await services.settings.update('gitPolicy', args.set, {
              by: actor.by,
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
        tool: 'git_policy',
        target: id,
        summary: `Change Git policy for ${project?.name ?? 'all projects'} to ${JSON.stringify(args.set)}`,
        args: { id, set: args.set },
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
     * @param args - Repository and optional confirmed digest
     * @param call - Administrator
     */
    async run(args, call) {
      const { project, confirm } = args;
      const ctx = { ...call.ctx, host: hostDeps(call.ctx) };
      const plan = await cleanup(ctx, { project }, call.actor.by);
      if (!confirm) {
        return result(JSON.stringify(plan), plan);
      }
      if (plan.confirm !== confirm || !plan.remove) {
        return result('Plan changed. Review the new preview.', plan);
      }
      return confirmIfPerson(call, {
        tool: 'git_cleanup',
        target: project,
        summary: `Delete ${plan.remove.length} landed branches in ${project} from plan ${confirm}`,
        args: { project, confirm },
        ref: args.approval_ref,
        waitSec: args.wait_sec,
        /** Rebuild and compare the approved plan. */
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
