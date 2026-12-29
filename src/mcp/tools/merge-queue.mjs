import { z } from 'zod';

import { jobFor } from '#api/auth/guard.mjs';
import { consumePasskey, ownsQueue } from '#api/routes/merge-queue.mjs';
import { landPolicy } from '#config/sections/merge-queue.mjs';
import { forbidden, invalid } from '#core/errors.mjs';
import { controls, control } from '#git/queue/control.mjs';
import { lanes } from '#git/queue/merge.mjs';
import { applyRemoval, removalFor, snapshot } from '#git/queue/removal.mjs';

import { audit } from './audit.mjs';
import { confirmsDestructive, confirmThen, confirmInput } from './confirm.mjs';
import { defineTool } from './definition.mjs';
import { jobId } from './input-schemas.mjs';
import { result } from './result.mjs';

/** @import { Job } from '../../services/models.d.ts' */
/** @import { ToolResult } from '../types.d.ts' */
/** @import { ToolCall } from '../types.d.ts' */

/**
 * Loads the agent's job so queue operations can be restricted to its project.
 * @param {ToolCall} call - Agent caller
 * @returns {Promise<Job>} The job that supplies the caller’s project scope.
 */
const agentJob = async call => {
  const own = jobFor(call.auth, undefined);
  if (!own) {
    throw invalid('Job token required');
  }

  return call.services.jobs.get(own);
};

const mergeQueueManageInput = z.strictObject({
  ...confirmInput,
  id: jobId,
  base: controls.shape.base,
  action: z.enum([
    'pause',
    'resume',
    'retry',
    'retry-failed',
    'remove-failed',
    'revoke',
    'reconcile',
  ]),
  candidate: controls.shape.candidate,
  outcome: controls.shape.outcome,
});

const mergeQueueSettingsInput = z.strictObject({
  ...confirmInput,
  project: jobId.optional(),
  patch: z
    .record(z.string(), z.unknown())
    .refine(
      value => landPolicy.safeParse(value).success,
      'Invalid merge queue settings'
    )
    .optional(),
});

const mergeQueueAddInput = controls
  .pick({
    confirmBase: true,
    base: true,
    id: true,
    depends: true,
    priority: true,
  })
  .extend({
    ...confirmInput,
    action: z.enum(['add', 'up', 'down', 'priority', 'remove']).default('add'),
  });

export const mergeTools = [
  defineTool({
    name: 'merge_queue_list',
    title: 'List merge queues',
    description:
      'Show queues, tested commits, the job that works on each entry with its state, and used tries, for accessible projects.',
    access: 'agent',
    annotations: { readOnlyHint: true, openWorldHint: false },
    input: z.strictObject({}),
    /** @param {Record<string, never>} args - No filters
     * @param {ToolCall} call - Authenticated caller
     * @returns {Promise<ToolResult>} The queue view visible to the caller.
     */
    async run(args, call) {
      let queues = await lanes(call.ctx);
      if (call.auth.role === 'agent') {
        const job = await agentJob(call);
        queues = queues.filter(queue => queue.project === job.projectId);
      }
      return result(JSON.stringify(queues), { queues });
    },
  }),
  defineTool({
    name: 'merge_queue_manage',
    title: 'Manage a merge queue',
    description:
      'Pause or resume a project queue, retry a failed job or revoke a standing grant. With a project ID, retry-failed and remove-failed change every failed entry at once. Reconcile an unknown landing with its candidate SHA and outcome using a fresh owner passkey session. Needs an owner, as over HTTP: a client on the server itself or a passkey session, never a token. Cannot approve.',
    access: 'admin',
    confirm: 'ask',
    annotations: { destructiveHint: true, openWorldHint: false },
    input: mergeQueueManageInput,
    /** @param {z.output<typeof mergeQueueManageInput>} args - Requested operation
     * @param {ToolCall} call - Authenticated caller
     * @returns {Promise<ToolResult>} The requested queue operation result or required confirmation.
     */
    async run(args, call) {
      // Before anyone is asked to confirm what would be refused.
      if (!ownsQueue(call.auth)) {
        throw forbidden('Owner approval required');
      }
      const { wait_sec, approval_ref, ...command } = args;
      return confirmThen(call, {
        tool: 'merge_queue_manage',
        target: command.id,
        summary:
          command.action === 'reconcile'
            ? `Mark ${command.id} (${command.candidate}) as ${command.outcome} on ${command.base ?? 'the default base'}`
            : `${command.action} merge queue for ${command.id}`,
        args: command,
        waitSec: wait_sec,
        ref: approval_ref,
        /**
         * Run only the confirmed queue operation.
         * @returns {Promise<ToolResult>} The queue outcome after approval.
         */
        async act() {
          if (command.action === 'reconcile') {
            await consumePasskey(call.ctx, call.auth);
          }
          await control(
            call.ctx,
            command,
            command.action === 'reconcile'
              ? `person:${call.auth.personId}`
              : call.actor.by,
            ownsQueue(call.auth)
          );
          return result('Merge queue updated');
        },
      });
    },
  }),
  defineTool({
    name: 'merge_queue_settings',
    title: 'Merge queue settings',
    access: 'admin',
    description:
      'Read or patch global defaults or a Git project’s merge queue overrides. Checks are arrays of command arguments. Does not grant landing approval.',
    input: mergeQueueSettingsInput,
    confirm: 'ask',
    annotations: { destructiveHint: true, openWorldHint: false },
    /** Read or update the policy.
     * @param {z.output<typeof mergeQueueSettingsInput>} args - Requested scope and fields
     * @param {ToolCall} call - Authenticated administrator
     * @returns {Promise<ToolResult>} The effective settings or the required confirmation.
     */
    async run(args, call) {
      const { project, patch, approval_ref, wait_sec } = args;
      /**
       * Apply only after a human confirms the exact patch.
       * @returns {Promise<ToolResult>} The settings after the approved patch.
       */
      const act = async () => {
        const { settings, projects } = call.services;
        let value;
        if (project) {
          const p = await projects.get(project);
          value = p.providerOverrides.mergeQueue ?? {};
          if (patch) {
            value = { ...value, ...patch };
            await projects.update(p.id, {
              providerOverrides: { ...p.providerOverrides, mergeQueue: value },
            });
          }
        } else {
          if (patch) {
            await settings.update('mergeQueue', patch, call.actor);
          }
          value = await settings.get('mergeQueue');
        }
        if (patch) {
          await audit(call, 'merge.settings', project ?? 'global', {
            keys: Object.keys(patch),
          });
        }
        return result(JSON.stringify(value), { value });
      };
      if (!patch) {
        return act();
      }
      return confirmThen(call, {
        tool: 'merge_queue_settings',
        target: project ?? 'global',
        summary: `Change merge queue settings for ${project ?? 'all projects'} to ${JSON.stringify(patch)}`,
        args: { project: project ?? null, patch },
        waitSec: wait_sec,
        ref: approval_ref,
        act,
      });
    },
  }),
  defineTool({
    name: 'merge_queue_add',
    title: 'Queue reviewed work',
    description:
      'Add reviewed work to the merge queue or adjust its position or remove it. For a different branch, read the warning before repeating with base and confirmBase true. Job agents are limited to their project. Approval removes the entry automatically. Cannot approve landing.',
    access: 'agent',
    confirm: 'ask',
    annotations: { destructiveHint: true, openWorldHint: false },
    input: mergeQueueAddInput,
    /**
     * Edits reviewed work without granting permission to land.
     * @param {z.output<typeof mergeQueueAddInput>} args - Queue command
     * @param {ToolCall} call - Authenticated caller
     * @returns {Promise<ToolResult>} The queue entry result or the required confirmation.
     */
    async run(args, call) {
      if (call.auth.role === 'agent') {
        const job = await agentJob(call);
        const target = await call.services.jobs.get(args.id);
        if (job.projectId !== target.projectId) {
          throw invalid('Wrong project');
        }
      }
      const { wait_sec, approval_ref, ...command } = args;
      /**
       * Apply the confirmed command in the caller's project.
       * @returns {Promise<ToolResult>} The queue entry after applying the approved command.
       */
      const act = async () => {
        await control(call.ctx, command, call.actor.by, false);
        return result('Merge queue updated');
      };
      if (command.action !== 'remove') {
        return act();
      }
      // An agent cannot confirm its own removal with a client form.
      const caller = confirmsDestructive(call.auth)
        ? call
        : { ...call, elicit: undefined };
      let removal;
      if (approval_ref) {
        const prior = await call.services.approvals.get(approval_ref);
        removal = snapshot.optional().parse(prior.detail.removal);
      } else {
        removal = await removalFor(call.ctx, command.id, command.base);
      }
      return confirmThen(caller, {
        tool: 'merge_queue_add',
        removal,
        target: command.id,
        summary: `Remove ${command.id} from the merge queue for ${removal?.base} at ${removal?.head}`,
        args: command,
        waitSec: wait_sec,
        ref: approval_ref,
        /** @returns {Promise<ToolResult>} Immediate form confirmation or legacy request */
        act: async () => {
          if (!removal) {
            return act();
          }
          await applyRemoval(call.ctx, {
            requestedBy: call.actor.by,
            detail: { removal },
          });
          return result('Merge queue updated');
        },
      });
    },
  }),
];
