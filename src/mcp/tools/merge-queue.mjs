import { z } from 'zod';

import { shown } from '#access/sensitive.mjs';
import { jobFor } from '#api/auth/guard.mjs';
import { isPerson } from '#api/auth/rights.mjs';
import { visibleApproval } from '#api/auth/scope/visibility.mjs';
import {
  assertMayCommand,
  operated,
  assertLandingConfirmed,
  ownsQueue,
} from '#api/routes/merge-queue.mjs';
import { landPolicy } from '#config/sections/merge-queue.mjs';
import { forbidden, invalid } from '#core/errors.mjs';
import { withoutPasskeys } from '#git/queue/approvals.mjs';
import { controls, control, projectActions } from '#git/queue/control.mjs';
import { lanes } from '#git/queue/merge.mjs';
import { applyRemoval, removalFor, snapshot } from '#git/queue/removal.mjs';
import { protectedProjectFields } from '#services/settings-owners.mjs';

import { audit } from './audit.mjs';
import { confirmsDestructive, confirmThen, confirmInput } from './confirm.mjs';
import { defineTool } from './definition.mjs';
import { jobId } from './input-schemas.mjs';
import { result } from './result.mjs';
import {
  settingsProject,
  confirmedProject,
  confirmedSettings,
} from './sensitive.mjs';

/** @import { Removal } from '#git/queue/removal.mjs' */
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

/**
 * The person and the token behind a call, for the audit log and for whose work
 * it is: what a token queues counts as the work of its person.
 *
 * @param {ToolCall} call - Authenticated caller
 * @returns {{ actorPersonId?: string | null, tokenId?: string }} Both
 */
const behind = ({ auth }) => ({
  actorPersonId: auth.personId,
  tokenId: auth.tokenId,
});

/**
 * @param {ToolCall} call - Authenticated caller
 * @param {{ id: string, base?: string }} command - The entry to remove
 * @param {string} [ref] - The approval the caller presents
 * @returns {Promise<Removal | undefined>} The entry to remove as it is, or as
 * it was approved; none for an approval that an older node filed
 */
const removalOf = async ({ ctx, services, auth }, { id, base }, ref) => {
  if (!ref) {
    return removalFor(ctx, id, base);
  }
  const prior = await visibleApproval(services, auth, ref);

  return snapshot.optional().parse(prior.detail.removal);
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

/**
 * @param {ToolCall} call - The caller and the services
 * @param {{ action: string, id: string }} command - A queue command
 * @returns {Promise<string>} The id of the project it is about
 */
const projectOfCommand = async ({ services }, { action, id }) => {
  let ref = id;
  if (!projectActions.has(action)) {
    const job = await services.jobs.get(id);
    ref = job.projectId;
  }
  const project = await services.projects.get(ref);
  return project.id;
};

/**
 * @param {ToolCall} call - The caller and the services
 * @param {string | undefined} project - The project, none for the defaults
 * @param {object} patch - The merge queue settings to change
 * @returns {Promise<{ projectId: string | null, owner: boolean }>} Who decides
 * the change: defaults apply to every project, and are for owners
 */
const whoseChange = async ({ services }, project, patch) => {
  if (!project) {
    return { projectId: null, owner: true };
  }
  const found = await services.projects.get(project);
  const overrides = /** @type {any} */ (found.providerOverrides);
  const paths = protectedProjectFields(/** @type {any} */ (found), {
    providerOverrides: {
      ...overrides,
      mergeQueue: { ...overrides.mergeQueue, ...patch },
    },
  });
  return { projectId: found.id, owner: paths.length > 0 };
};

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
      const all = await lanes(call.ctx);
      let queues = (isPerson(call.auth) ? operated(call.auth, all) : all).map(
        withoutPasskeys
      );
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
      const projectId = await projectOfCommand(call, command);
      return confirmThen(call, {
        projectId,
        tool: 'merge_queue_manage',
        target: command.id,
        summary:
          command.action === 'reconcile'
            ? `Mark ${command.id} (${command.candidate}) as ${command.outcome} on ${command.base ?? 'the default base'}`
            : `${command.action} merge queue for ${command.id}`,
        // Only a reconcile names the base and the candidate.
        whole:
          command.action === 'reconcile' ||
          !(command.base || command.candidate || command.outcome),
        args: command,
        waitSec: wait_sec,
        ref: approval_ref,
        /**
         * Run only the confirmed queue operation.
         * @returns {Promise<ToolResult>} The queue outcome after approval.
         */
        async act() {
          if (command.action === 'reconcile') {
            await assertLandingConfirmed(
              call.ctx,
              call.auth,
              `Record the landing of ${shown(command.id)} as ${command.outcome ?? 'settled'}`
            );
          }
          await control(
            call.ctx,
            { ...command, behind: behind(call) },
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
      const { patch, approval_ref, wait_sec } = args;
      const target = await settingsProject(call, args.project, Boolean(patch));
      const project = target?.id;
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
            // All overrides are written back, so only at the revision read.
            await projects.update(
              p.id,
              {
                providerOverrides: {
                  ...p.providerOverrides,
                  mergeQueue: value,
                },
              },
              { revision: p.revision, check: confirmedProject(call) }
            );
          }
        } else {
          if (patch) {
            await settings.update('mergeQueue', patch, {
              ...call.actor,
              check: confirmedSettings(call),
            });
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
      const change = await whoseChange(call, project, patch);
      return confirmThen(call, {
        ...change,
        tool: 'merge_queue_settings',
        target: project ?? 'global',
        summary: `Change merge queue settings for ${project ?? 'all projects'} to ${JSON.stringify(patch)}`,
        whole: true,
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
      if (isPerson(call.auth)) {
        await assertMayCommand(call.ctx, call.auth, command);
      }
      /**
       * Apply the confirmed command in the caller's project.
       * @returns {Promise<ToolResult>} The queue entry after applying the approved command.
       */
      const act = async () => {
        await control(
          call.ctx,
          { ...command, behind: behind(call) },
          call.actor.by,
          false
        );
        return result('Merge queue updated');
      };
      if (command.action !== 'remove') {
        return act();
      }
      const projectId = await projectOfCommand(call, command);
      // An agent cannot confirm its own removal with a client form.
      const caller = confirmsDestructive(call.auth)
        ? call
        : { ...call, elicit: undefined };
      const removal = await removalOf(call, command, approval_ref);
      return confirmThen(caller, {
        projectId,
        tool: 'merge_queue_add',
        removal,
        target: command.id,
        summary: `Remove ${command.id} from the merge queue for ${removal?.base} at ${removal?.head}`,
        whole: Boolean(removal),
        args: command,
        waitSec: wait_sec,
        ref: approval_ref,
        /** @returns {Promise<ToolResult>} Immediate form confirmation or legacy request */
        act: async () => {
          if (!removal) {
            return act();
          }
          await applyRemoval(
            call.ctx,
            { requestedBy: call.actor.by, detail: { removal } },
            behind(call)
          );
          return result('Merge queue updated');
        },
      });
    },
  }),
];
