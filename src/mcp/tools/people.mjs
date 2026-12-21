import { z } from 'zod';

import { invalid } from '#core/errors.mjs';
import { redactUrl } from '#core/url.mjs';
import { enqueueNotification } from '#messaging/outbox.mjs';
import { channelsWithWeb } from '#messaging/web-chat.mjs';
import { clarify } from '#orchestrator/decisions.mjs';

import { defineTool, result, senderLine, senderView } from './shared.mjs';

const NOTIFY_KINDS = /** @type {const} */ ([
  'info',
  'question',
  'blocked',
  'alert',
  'progress',
]);

export const peopleTools = [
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
     * @param _args - The validated input (unused)
     * @param call - The caller, its context and the services
     * @returns The text and structured result
     */
    async run(_args, call) {
      const projects = await call.services.projects.list();
      const view = projects.map(project => ({
        id: project.id,
        name: project.name,
        sourceKind: project.sourceKind,
        source: redactUrl(project.source),
        defaultBranch: project.defaultBranch,
        pushBranches: project.pushBranches,
        labels: project.labels,
      }));
      const lines = view.map(
        project =>
          `- ${project.name} (${project.sourceKind} ${project.source}, branch ${project.defaultBranch ?? 'default'}` +
          `${project.pushBranches ? ', pushes branches' : ''})`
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
      '(their role, what they may ask for), which chat platforms reach them and whether they prefer DMs. Use names ' +
      'or aliases with notify_humans.',
    access: 'read',
    input: z.strictObject({}),
    annotations: { readOnlyHint: true, openWorldHint: false },
    /**
     * Runs `list_people`.
     *
     * @param _args - The validated input (unused)
     * @param call - The caller, its context and the services
     * @returns The text and structured result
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
        ...(full ? { identities: person.identities } : {}),
      }));
      const lines = view.map(
        person =>
          `- ${senderLine(person)}; ${person.platforms.join(', ') || 'no chat identity'}` +
          `${person.preferDm ? '; prefers DMs' : ''}`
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
      'Send a message to the humans over the configured chat channels (the group, or DMs). kind: info (FYI), ' +
      'question (needs an answer; replies come back as requests), blocked (you cannot continue without them), alert ' +
      '(something is wrong), progress. to: person names or role:owner, role:approver etc. to mention (default: nobody in particular). ' +
      'Orchestrators use decision_request for all human decisions. Keep notices short and never ask for credentials.',
    access: 'steer',
    input: z.strictObject({
      text: z.string().trim().min(1).max(4000),
      kind: z.enum(NOTIFY_KINDS).default('info'),
      to: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
      dm: z
        .boolean()
        .default(false)
        .describe('send to the named people directly instead of the group'),
      channel: z
        .string()
        .min(1)
        .max(100)
        .optional()
        .describe('channel id; default: every enabled channel'),
    }),
    annotations: { destructiveHint: false, openWorldHint: true },
    /**
     * Runs `notify_humans`.
     *
     * @param args - The validated input
     * @param call - The caller, its context and the services
     * @returns The text and structured result
     */
    async run(args, call) {
      if (
        call.auth.role === 'orchestrator' &&
        ['question', 'blocked'].includes(args.kind)
      ) {
        const approval = await call.services.approvals.createDecision(
          {
            ...clarify(args.text),
            title: 'Orchestrator decision',
          },
          { by: call.auth.actor }
        );
        return result(`Decision ${approval.ref} is waiting in Approvals.`, {
          approval,
        });
      }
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

      const queued = await enqueueNotification(call.services, args);
      const data = { id: queued.id, kind: args.kind, count: recipients.length };
      const event = await call.services.eventsLog.append('messaging.notify', {
        data,
      });
      await call.services.audit.record({
        actor: call.auth.actor,
        via: 'mcp',
        action: 'messaging.notify',
        target: queued.id,
        data,
      });
      const delivery = enabled.length
        ? `Queued for delivery (${args.channel ?? enabled.map(channel => channel.id).join(', ')}).`
        : 'No messaging channel is enabled: the message is queued. Ask a human to add one.';

      return result(delivery, { eventId: event.id, channels: enabled.length });
    },
  }),
];
