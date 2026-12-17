import { z } from 'zod';

import { jobFor } from '#api/auth/guard.mjs';
import { MAX_APPROVAL_WAIT_SEC } from '#api/constants.mjs';
import { invalid } from '#core/errors.mjs';
import { PERSON_ROLES } from '#services/constants.mjs';

import {
  audit,
  clip,
  defineTool,
  result,
  senderLine,
  senderView,
} from './shared.mjs';

/** @import { Approval } from '#services/types.d.ts' */

const NOTIFY_KINDS = /** @type {const} */ ([
  'info',
  'question',
  'blocked',
  'alert',
  'progress',
]);

/**
 * Git sources may embed credentials (`https://user:token@host/...`);
 * listings never show them.
 *
 * @param {string} source - A git URL or local path
 * @returns {string} The source without credentials
 */
const redactSource = source => {
  const url = URL.parse(source);

  if (!url || (!url.username && !url.password)) {
    return source;
  }

  url.username = '';
  url.password = '';

  return url.href;
};

/**
 * One line describing an approval.
 *
 * @param {Approval} approval - The approval
 * @returns {string} Its ref, state, kind, summary and requester
 */
const approvalLine = approval =>
  `${approval.ref} [${approval.state}] (${approval.kind}) ${clip(approval.summary, 300)} — requested by ${approval.requestedBy}`;

export const peopleTools = [
  defineTool({
    name: 'list_projects',
    title: 'Projects',
    description:
      'The registered projects jobs can run in: name, source (git URL or local path), default branch, labels.',
    access: 'read',
    input: z.strictObject({}),
    annotations: { readOnlyHint: true },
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
        source: redactSource(project.source),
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
    annotations: { readOnlyHint: true },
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
      '(something is wrong), progress. to: person names or roles to mention (default: nobody in particular). ' +
      'Keep it short; options as a list. Never ask for credentials. For yes/no permission use request_approval.',
    access: 'orchestrator',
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
    /**
     * Runs `notify_humans`.
     *
     * @param args - The validated input
     * @param call - The caller, its context and the services
     * @returns The text and structured result
     */
    async run(args, call) {
      const recipients = args.to ?? [];
      for (const name of recipients) {
        if (/** @type {readonly string[]} */ (PERSON_ROLES).includes(name)) {
          continue;
        }

        await call.services.people.get(name);
      }

      if (args.dm && recipients.length === 0) {
        throw invalid('dm needs at least one name or role in to');
      }

      const messaging = await call.services.settings.get('messaging');
      const enabled = messaging.channels.filter(channel => channel.enabled);
      if (
        args.channel &&
        !enabled.some(channel => channel.id === args.channel)
      ) {
        throw invalid(
          `channel ${args.channel} is not an enabled messaging channel`
        );
      }

      const event = await call.services.eventsLog.append('messaging.notify', {
        data: {
          kind: args.kind,
          text: args.text,
          to: recipients,
          dm: args.dm,
          channel: args.channel ?? null,
          by: call.actor.by,
        },
      });
      await audit(call, 'messaging.notify', args.channel ?? null, {
        kind: args.kind,
        to: recipients,
        dm: args.dm,
      });
      const delivery = enabled.length
        ? `Queued for delivery (${args.channel ?? enabled.map(channel => channel.id).join(', ')}).`
        : 'No messaging channel is enabled: the message is only logged. Ask a human to add one.';

      return result(delivery, { eventId: event.id, channels: enabled.length });
    },
  }),

  defineTool({
    name: 'request_approval',
    title: 'Ask a human for approval',
    description:
      'Ask the owners/approvers to approve a risky action (merging to the main branch, force pushing, deleting data, ' +
      'spending money, changing credentials or settings). Returns the approval ref; humans answer in chat or the ' +
      "dashboard. wait_sec blocks up to that long for the decision (keep it below your MCP client's request timeout, " +
      'often 60 s); otherwise poll approvals_pending. Only proceed once the state is approved.',
    access: 'agent',
    input: z.strictObject({
      kind: z
        .string()
        .trim()
        .min(1)
        .max(64)
        .describe('short category, e.g. git.push, merge, delete, settings'),
      summary: z
        .string()
        .trim()
        .min(1)
        .max(2000)
        .describe('what exactly will happen if approved, and why'),
      detail: z.record(z.string(), z.unknown()).optional(),
      timeout_sec: z
        .number()
        .int()
        .min(5)
        .max(86_400)
        .optional()
        .describe('how long humans have to decide'),
      wait_sec: z.number().int().min(0).max(MAX_APPROVAL_WAIT_SEC).default(0),
      job_id: z.string().min(1).max(100).optional(),
      session_id: z.string().min(1).max(200).optional(),
    }),
    /**
     * Runs `request_approval`.
     *
     * @param args - The validated input
     * @param call - The caller, its context and the services
     * @returns The text and structured result
     */
    async run(args, call) {
      const jobId = jobFor(call.auth, args.job_id);
      let approval = await call.services.approvals.create({
        kind: args.kind,
        summary: args.summary,
        detail: args.detail ?? {},
        requestedBy: call.auth.actor,
        sessionId: args.session_id ?? null,
        jobId,
        timeoutSec: args.timeout_sec,
      });
      await audit(call, 'approval.request', approval.ref, {
        kind: approval.kind,
        summary: approval.summary,
      });

      if (args.wait_sec > 0) {
        const remainingMs = Math.min(
          args.wait_sec * 1000,
          Math.max(0, approval.expiresAt - call.ctx.clock.now()) + 1000
        );
        approval = await call.services.approvals.waitFor(
          approval.id,
          remainingMs
        );
      }

      const text =
        approval.state === 'pending'
          ? `Approval ${approval.ref} is pending; expires ${new Date(approval.expiresAt).toISOString()}.`
          : `Approval ${approval.ref} was ${approval.state}${approval.decidedBy ? ` by ${approval.decidedBy}` : ''}.`;

      return result(text, { approval });
    },
  }),

  defineTool({
    name: 'approvals_pending',
    title: 'Pending approvals',
    description:
      "Approvals still waiting for a human decision, oldest first; pass ref to check one approval's state.",
    access: 'read',
    input: z.strictObject({ ref: z.string().min(1).max(100).optional() }),
    annotations: { readOnlyHint: true },
    /**
     * Runs `approvals_pending`.
     *
     * @param args - The validated input
     * @param call - The caller, its context and the services
     * @returns The text and structured result
     */
    async run(args, call) {
      if (args.ref) {
        const approval = await call.services.approvals.get(args.ref);

        return result(approvalLine(approval), { approvals: [approval] });
      }

      const approvals = await call.services.approvals.pending();

      return result(
        approvals.map(approvalLine).join('\n') || 'No pending approvals.',
        { approvals }
      );
    },
  }),
];
