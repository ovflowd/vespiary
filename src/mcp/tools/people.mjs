import { z } from 'zod';

import { readScope } from '#api/auth/scope/visibility.mjs';
import {
  notificationSettings,
  progressSchema,
} from '#config/sections/messaging.mjs';
import { invalid } from '#core/errors.mjs';
import { redactUrl } from '#core/url.mjs';
import { enqueueFor } from '#messaging/notes.mjs';
import { channelsWithWeb } from '#messaging/web-chat.mjs';
import { projectJobBranches } from '#services/job-branch.mjs';

import { audit } from './audit.mjs';
import { confirmThen, confirmInput } from './confirm.mjs';
import { defineTool } from './definition.mjs';
import { result } from './result.mjs';
import { senderLine, senderView } from './sender-view.mjs';
import { confirmedSettings } from './sensitive.mjs';

/** @import { ToolCall, ToolResult } from '../types.d.ts' */

const NOTIFY_KINDS = /** @type {const} */ ([
  'info',
  'question',
  'blocked',
  'alert',
  'progress',
]);

const notifyHumansInput = z.strictObject({
  text: z.string().trim().min(1).max(4000),
  kind: z.enum(NOTIFY_KINDS).default('info'),
  to: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
  dm: z
    .boolean()
    .default(false)
    .describe('require names or roles in to; every message is private'),
  channel: z
    .string()
    .min(1)
    .max(100)
    .optional()
    .describe('channel id; default: every enabled channel'),
});

const settingsInput = z.strictObject({
  ...confirmInput,
  patch: z
    .strictObject({
      notifications: notificationSettings.optional(),
      progress: z
        .strictObject({
          level: progressSchema.unwrap().shape.level.removeDefault().optional(),
          dailyBrief: progressSchema
            .unwrap()
            .shape.dailyBrief.removeDefault()
            .optional(),
        })
        .optional(),
    })
    .optional(),
});

export const peopleTools = [
  defineTool({
    name: 'notification_settings',
    title: 'Chat notifications',
    description:
      'Read chat schedules or patch messaging.notifications and progress. Frequencies are immediate, 1m to 1440m, daily, never or inherit. Changes require approval.',
    access: 'admin',
    confirm: 'ask',
    input: settingsInput,
    annotations: { destructiveHint: true, openWorldHint: false },
    /** @param {z.output<typeof settingsInput>} args - Schedule and confirmation
     * @param {ToolCall} call - Administrator
     * @returns {Promise<ToolResult>} Notification settings only
     */
    async run({ patch, approval_ref, wait_sec }, call) {
      /** @returns {Promise<ToolResult>} Approved settings */
      const act = async () => {
        const { settings } = call.services;
        if (patch) {
          await settings.update('messaging', patch, {
            ...call.actor,
            check: confirmedSettings(call),
          });
          await audit(call, 'messaging.notifications', 'global', {
            keys: Object.keys(patch),
          });
        }
        const { notifications, progress } = await settings.get('messaging');
        const value = { notifications: notifications ?? {}, progress };
        return result(JSON.stringify(value), { value });
      };
      if (!patch) {
        return act();
      }
      return confirmThen(call, {
        owner: true,
        tool: 'notification_settings',
        target: 'global',
        summary: `Change chat notifications to ${JSON.stringify(patch)}`,
        whole: true,
        args: { patch },
        waitSec: wait_sec,
        ref: approval_ref,
        act,
      });
    },
  }),

  defineTool({
    name: 'list_projects',
    title: 'Projects',
    description:
      'The registered projects jobs can run in: name, source (git URL or local path), default branch, labels.',
    access: 'read',
    input: z.strictObject({}),
    annotations: { readOnlyHint: true, openWorldHint: false },
    /**
     * Runs `list_projects`.
     *
     * @param {Record<string, never>} _args - The validated input (unused)
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
     */
    async run(_args, call) {
      const projects = await call.services.projects.list();
      const scope = await readScope(call.services, call.auth);
      const view = projects
        .filter(p => !scope || scope.includes(p.id))
        .map(project => ({
          id: project.id,
          name: project.name,
          sourceKind: project.sourceKind,
          source: redactUrl(project.source),
          defaultBranch: project.defaultBranch,
          pushBranches: project.pushBranches,
          jobBranchPatterns: projectJobBranches(project),
          labels: project.labels,
        }));
      const lines = view.map(
        project =>
          `- ${project.name} (${project.sourceKind} ${project.source}, branch ${project.defaultBranch ?? 'default'}` +
          `${project.pushBranches ? ', pushes branches' : ''}, custom job branches: ${project.jobBranchPatterns.join(', ') || 'none'})`
      );

      return result(lines.join('\n') || 'No projects registered.', {
        projects: view,
      });
    },
  }),

  defineTool({
    name: 'list_people',
    title: 'People',
    description:
      'The humans Vespiary talks to: name, aliases, roles (owner, approver, member, observer), what each may do ' +
      '(ask, request jobs, approve, steer the queue; in which projects and chats), a description an admin wrote ' +
      '(their role, what they may ask for) and which chat platforms reach them. Use names or aliases with ' +
      'notify_humans.',
    access: 'read',
    input: z.strictObject({}),
    annotations: { readOnlyHint: true, openWorldHint: false },
    /**
     * Runs `list_people`.
     *
     * @param {Record<string, never>} _args - The validated input (unused)
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
     */
    async run(_args, call) {
      const people = await call.services.people.list();
      const full = call.auth.role === 'admin';
      // Chat identities are phone numbers and account ids: only admins see
      // them.
      const view = people.map(person => ({
        ...senderView(person),
        preferDm: person.preferDm,
        platforms: Object.keys(person.identities),
        ...(full
          ? {
              identities: person.identities,
              provenIdentities: person.provenIdentities,
            }
          : {}),
      }));
      const lines = view.map(
        person =>
          `- ${senderLine(person)}; ${person.platforms.join(', ') || 'no chat identity'}`
      );

      return result(lines.join('\n') || 'No people registered.', {
        people: view,
      });
    },
  }),

  defineTool({
    name: 'notify_humans',
    title: 'Message the humans',
    description:
      'Send a private message to people over the configured chat channels, never to the group. kind: question (needs an ' +
      'answer; replies come back as requests), blocked (you cannot continue without them), alert (something is wrong ' +
      'and they must act), info or progress (good to know). It is only a message and never an approval. to: person ' +
      'names or role:owner, role:approver etc. who get it (default: the owners). From an orchestrator, question, ' +
      'blocked and alert go out at once, up to 3 an hour for each person; info, progress and what is over that join the ' +
      'daily digest, and the answer says so. Saved notification rules win. Use decision_request when a human must ' +
      'choose or something cannot wait, and reply to answer what somebody asked. Send one message per matter, in one ' +
      'or two plain sentences (at most 400 characters from an orchestrator) and, only if they must act, a line ' +
      'starting "To do:". Vespiary adds the header, emoji and time. No emoji or headings. Never ask for credentials.',
    access: 'steer',
    input: notifyHumansInput,
    annotations: { destructiveHint: false, openWorldHint: true },
    /**
     * Runs `notify_humans`.
     *
     * @param {z.output<typeof notifyHumansInput>} args - The validated input
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
     */
    async run(args, call) {
      const recipients = args.to ?? [];
      if (args.dm && recipients.length === 0) {
        throw invalid('dm needs at least one name or role in to');
      }

      const messaging = await call.services.settings.get('messaging');
      const enabled = channelsWithWeb(messaging).filter(
        channel => channel.enabled
      );
      if (
        args.channel &&
        !enabled.some(channel => channel.id === args.channel)
      ) {
        throw invalid(
          `channel ${args.channel} is not an enabled messaging channel`
        );
      }

      const queued = await enqueueFor(
        call.services,
        call.auth.role,
        args,
        call.ctx.clock.now()
      );
      const data = { id: queued.id, kind: args.kind, count: recipients.length };
      const event = await call.services.eventsLog.append('messaging.notify', {
        data,
      });
      await audit(call, 'messaging.notify', queued.id, data);
      const delivery = enabled.length
        ? (queued.note ??
          `Queued for delivery (${args.channel ?? enabled.map(channel => channel.id).join(', ')}).`)
        : 'No messaging channel is enabled: the message is queued. Ask a human to add one.';

      return result(delivery, { eventId: event.id, channels: enabled.length });
    },
  }),
];
