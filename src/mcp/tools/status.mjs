import { z } from 'zod';

import { readScope, requestPosterOf } from '#api/auth/scope.mjs';
import { invalid } from '#core/errors.mjs';
import { ago, parseSince } from '#core/time.mjs';
import { orchestratorOfScope } from '#orchestrator/instances.mjs';
import { boardTextSchema } from '#services/board.mjs';
import { USAGE_GROUPS } from '#services/constants.mjs';
import { notificationQuery, notifications } from '#services/notifications.mjs';

import { defineTool, isoTime, projectNames, result } from './shared.mjs';
import { liveSnapshot, renderSnapshot, usageLine } from './snapshot.mjs';

export const statusTools = [
  defineTool({
    name: 'list_notifications',
    title: 'Notifications',
    description:
      'Read current actionable items and recent notices with scoped counts.',
    access: 'read',
    input: notificationQuery,
    annotations: { readOnlyHint: true, openWorldHint: false },
    /**
     * Read the caller's inbox.
     * @param args - Page
     * @param call - Caller
     * @returns The inbox
     */
    async run(args, call) {
      const { services, auth, ctx } = call;
      const projectIds = await readScope(services, auth);
      const data = await notifications(
        services,
        {
          projectIds,
          personId: requestPosterOf(auth),
          owner: auth.personId
            ? `person:${auth.personId}`
            : (auth.tokenId ?? auth.actor),
          admin: auth.role === 'admin',
        },
        ctx.clock.now(),
        args
      );
      return result(JSON.stringify(data), data);
    },
  }),
  defineTool({
    name: 'get_status',
    title: 'Status board',
    description:
      "Read the orchestrator's latest published status board (what it is working on, blockers, next steps) and how old it is.",
    access: 'worker',
    input: z.strictObject({}),
    annotations: { readOnlyHint: true, openWorldHint: false },
    /**
     * Runs `get_status`.
     *
     * @param _args - The validated input (unused)
     * @param call - The caller, its context and the services
     * @returns The text and structured result
     */
    async run(_args, call) {
      const board = await call.services.board.get();
      const now = call.ctx.clock.now();
      const header = board.updatedAt
        ? `(published ${ago(board.updatedAt, now)} by ${board.updatedBy})`
        : '';

      return result(
        board.text ? `${header}\n${board.text}` : 'No status published yet.',
        {
          text: board.text,
          updatedAt: board.updatedAt,
          updatedBy: board.updatedBy,
        }
      );
    },
  }),

  defineTool({
    name: 'get_live_status',
    title: 'Live status',
    description:
      'Live facts read now: orchestrator state, leader node, job counts, running jobs with their latest progress, the ' +
      'head of the queue, parked jobs, finished jobs not yet acknowledged, pending approvals, open requests, token ' +
      'usage today and node health. Read-only.',
    access: 'read',
    input: z.strictObject({
      format: z
        .enum(['markdown', 'json'])
        .default('markdown')
        .describe('markdown for reading, json for the raw snapshot'),
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
    /**
     * Runs `get_live_status`.
     *
     * @param args - The validated input
     * @param call - The caller, its context and the services
     * @returns The text and structured result
     */
    async run(args, call) {
      const snapshot = await liveSnapshot(call);
      if (args.format === 'json') {
        return result(JSON.stringify(snapshot), snapshot);
      }

      const names = await projectNames(call.services);

      return result(renderSnapshot(snapshot, names), snapshot);
    },
  }),

  defineTool({
    name: 'set_status',
    title: 'Publish status board',
    description:
      'Publish the status board that humans and agents read with get_status. Replace the whole text: current work, ' +
      'blockers, what you wait for. Markdown, at most 100 000 characters. With several orchestrators, each publishes ' +
      'its own section of the shared board.',
    access: 'orchestrator',
    input: z.strictObject({ text: boardTextSchema.min(1) }),
    annotations: {
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    /**
     * Runs `set_status`.
     *
     * @param args - The validated input
     * @param call - The caller, its context and the services
     * @returns The text and structured result
     */
    async run(args, call) {
      const board = await call.services.board.set(args.text, call.actor, {
        section: orchestratorOfScope(call.auth.scope),
      });

      return result('Status published.', { ...board });
    },
  }),

  defineTool({
    name: 'usage_summary',
    title: 'Token usage',
    description:
      'Token usage and cost grouped by provider, account, model, effort, job, day, node or role (orchestrator vs swarm) since ' +
      'a point in time (a duration like 24h or 7d, an ISO date, or ms since epoch).',
    access: 'read',
    input: z.strictObject({
      by: z.enum(USAGE_GROUPS).default('provider'),
      since: z.string().max(40).default('24h'),
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
    /**
     * Runs `usage_summary`.
     *
     * @param args - The validated input
     * @param call - The caller, its context and the services
     * @returns The text and structured result
     */
    async run(args, call) {
      const since = parseSince(args.since, call.ctx.clock.now());
      if (since === undefined || Number.isNaN(since)) {
        throw invalid('since must be a duration like 24h, an ISO date or ms');
      }

      const rows = await call.services.usage.summary({ by: args.by, since });
      const lines = rows.map(
        row =>
          `- ${row.key ?? '(none)'}: ${usageLine(row)} (${row.records} records)`
      );

      return result(
        [
          `Usage by ${args.by} since ${isoTime(since)}:`,
          ...(lines.length ? lines : ['(no usage recorded)']),
        ].join('\n'),
        { by: args.by, since, rows }
      );
    },
  }),
];
