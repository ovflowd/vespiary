import { z } from 'zod';

import { baseBranch } from '#config/sections/merge-queue.mjs';
import { forbidden } from '#core/errors.mjs';
import {
  qualifiedBranchName,
  queueAddress,
} from '#git/branches/work-target.mjs';
import { control, controls, inspectFailed } from '#git/queue/control.mjs';
import { grantReviews } from '#git/queue/grant-reviews.mjs';
import { lanes } from '#git/queue/merge.mjs';
import { grantScope } from '#git/queue/standing-grant.mjs';
import { laneWithPolicy } from '#git/queue/state.mjs';
import { grantChecks } from '#git/required-reader.mjs';

import { batchAudit } from '../audit.mjs';
import { authOf } from '../auth/caller.mjs';
import { requireAdmin } from '../auth/guard.mjs';
import { validate } from '../validation.mjs';
import { landingView } from './landing-view.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Viewed } from './landing-view.mjs' */
/** @import { FastifyRequest } from 'fastify' */
/** @import { Auth, RouteContext, RouteSpec } from '../types.d.ts' */
/** @import { Result } from '#git/ci/types.d.ts' */

/** @typedef {Awaited<ReturnType<typeof lanes>>[number]} QueueLane */
/**
 * @typedef {QueueLane['entries'][number] & Partial<Viewed> & {
 * ci: Result | undefined,
 * title?: string,
 * parentId?: string | null,
 * verdict?: string
 * }} QueueEntryView
 */
/** @typedef {Omit<QueueLane, 'entries'> & { entries: QueueEntryView[] }} QueueView */

/**
 * Use the same definition of queue ownership over HTTP and MCP.
 * @param {Pick<Auth,'via'>} auth - Request identity
 * @returns {boolean} True for a passkey session or the local socket.
 */
export const ownsQueue = auth => auth.via !== 'token';
export const mergeQueueQuery = z.object({
  grantProject: z.string().min(1).max(100).optional(),
  grantBase: baseBranch.optional(),
});
/** @type {RouteSpec[]} */
export const MERGE_ROUTES = [
  {
    method: 'GET',
    url: '/merge-queue',
    preHandler: requireAdmin(),
    /**
     * Lists queues.
     * @param {RouteContext} ctx - Daemon
     * @param {FastifyRequest} request - Who looks at them
     * @returns {Promise<(QueueView & {grantPreview?: Awaited<ReturnType<typeof grantPreview>>})[]>}
     * Entries include check status and available owner decisions.
     */
    async handler(ctx, request) {
      const query = validate(mergeQueueQuery, request?.query, 'query');
      const queues = await lanes(ctx);
      const selected = queues.find(
        queue =>
          queue.project === query.grantProject && queue.base === query.grantBase
      );
      const preview = await previewOf(ctx, request, selected);
      const results = await ctx.services.ci.results(
        queues.flatMap(queue => queue.entries.map(entry => entry.head))
      );
      const ids = queues.flatMap(queue =>
        queue.entries.flatMap(entry =>
          entry.state === 'removed' ? [entry.id] : [entry.id, entry.review]
        )
      );
      const labels = await ctx.services.jobs.mergeLabels([...new Set(ids)]);
      const refused = await readRefusals(ctx, queues);
      /** @type {Map<string,Viewed>} */
      const views = new Map();
      for (const queue of queues) {
        const undecided = queue.entries.filter(
          entry => entry.state === 'needs decision'
        );

        for (const entry of undecided) {
          const view = await landingView(ctx, authOf(request), queue, entry);
          views.set(queue.key + entry.id, view);
        }
      }

      return queues.map(queue => ({
        ...queue,
        ...(queue === selected && { grantPreview: preview }),
        refused: refused.filter(
          r => queue.project === r.project && queue.base === r.base
        ),
        entries: queue.entries.map(entry => {
          const landing = views.get(queue.key + entry.id);
          const job = labels.get(entry.id);

          return {
            ...entry,
            ...landing,
            ci: results.get(queue.project + entry.head),
            title: job?.title,
            parentId: job?.parentId,
            verdict: labels.get(entry.review)?.verdict,
          };
        }),
      }));
    },
  },
  {
    method: 'POST',
    url: '/merge-queue',
    preHandler: requireAdmin(),
    /**
     * Changes the queue.
     * @param {RouteContext} ctx - Daemon
     * @param {FastifyRequest} request - Queue command
     * @returns {Promise<NonNullable<Awaited<ReturnType<typeof control>>> | Awaited<ReturnType<typeof inspectFailed>> | { ok: boolean }>}
     * Inspection details when available, otherwise an acknowledgement.
     */
    handler: async (ctx, request) => {
      const auth = authOf(request);
      const input = validate(controls, request.body, 'body');
      if (input.previewFailed) {
        return inspectFailed(ctx, input, ownsQueue(auth));
      }
      if (['approve', 'grant', 'reconcile'].includes(input.action)) {
        await consumePasskey(ctx, auth);
      }
      const actor = auth.personId ? `person:${auth.personId}` : auth.actor;
      const inspection = await control(
        ctx,
        { ...input, batch: batchAudit(request) },
        actor,
        ownsQueue(auth)
      );
      return inspection ?? { ok: true };
    },
  },
];
/** @param {RouteContext} ctx - Daemon
 * @param {FastifyRequest} request - Who wants the preview
 * @param {QueueLane|undefined} selected - Target branch, if requested
 * @returns {ReturnType<typeof grantPreview>} Preview of the selected target */
const previewOf = async (ctx, request, selected) =>
  selected && grantPreview(ctx, authOf(request), selected);

/**
 * @param {RouteContext} ctx - Daemon
 * @param {Auth} auth - Owner viewing the grant
 * @param {QueueLane} queue - Queue just displayed
 * @returns {Promise<{reviews: Awaited<ReturnType<typeof grantReviews>>, github: Awaited<ReturnType<typeof grantChecks>>}|undefined>} Current coverage and branch status
 */
async function grantPreview(ctx, auth, queue) {
  if (auth.via !== 'web' || !auth.credentialId || !auth.personId) {
    throw forbidden('Use an owner passkey session to preview a landing grant');
  }
  const project = await ctx.services.projects.get(queue.project);
  const { lane, policy } = await laneWithPolicy(ctx, project, queue.base);
  if (
    grantScope(lane, true) !== queue.waitingScope ||
    policy.approvalMode === 'per-entry'
  ) {
    return;
  }
  const actor = `person:${auth.personId}`;
  const [github, reviews] = await Promise.all([
    grantChecks(ctx, project, {
      base: qualifiedBranchName(lane.base),
      selected: policy.requiredChecks,
    }),
    grantReviews(ctx, lane, actor, policy),
  ]);
  return { github, reviews };
}
/**
 * @param {ModuleContext} ctx - Daemon
 * @param {Awaited<ReturnType<typeof lanes>>} queues - Every queue
 * @returns {Promise<(Awaited<ReturnType<ModuleContext['services']['jobs']['refusals']>>[number] & {base?:string})[]>} Approved
 * work outside the queues, which must not hide them if it fails
 */
async function readRefusals(ctx, queues) {
  try {
    const refused = await ctx.services.jobs.refusals(queues);
    const result = [];
    for (const [id, items] of Map.groupBy(refused, item => item.project)) {
      const addresses = queues
        .filter(queue => queue.project === id)
        .map(queue => queue.base);
      if (!addresses.length) {
        continue;
      }
      const project = await ctx.services.projects.get(id);
      const bases = await ctx.services.jobs.workBases(
        project,
        items.map(item => item.id)
      );
      for (const item of items) {
        result.push({
          ...item,
          base: queueAddress(addresses, bases.get(item.id)),
        });
      }
    }
    return result;
  } catch (err) {
    ctx.log.warn({ err }, 'Could not read why the merge queue refused work');
    return [];
  }
}
/** Limit each fresh owner sign-in to one landing authorization, including
 * concurrent decisions on different nodes.
 * @param {ModuleContext} ctx - Daemon
 * @param {Auth} auth - Request identity
 * @param {string} scope - Authorized operation */
export async function consumePasskey(ctx, auth, scope = 'landing') {
  const { authenticatedAt, personId } = auth;
  if (
    auth.role !== 'admin' ||
    auth.via !== 'web' ||
    !auth.credentialId ||
    !personId ||
    !authenticatedAt ||
    authenticatedAt > ctx.clock.now() ||
    ctx.clock.now() - authenticatedAt > 300000
  ) {
    throw forbidden(
      `Sign in again with an owner passkey to authorize ${scope}`
    );
  }
  const { kv } = ctx.services;
  const ns = scope === 'landing' ? 'merge.passkey' : 'approvals.bulk.passkey';
  const previous = await kv.get(ns, personId);
  if (previous >= authenticatedAt) {
    throw forbidden('Passkey sign-in already used');
  }
  const claimed = await kv.compareAndSet(
    ns,
    personId,
    previous,
    authenticatedAt
  );
  if (!claimed) {
    throw forbidden(`Sign in again before authorizing ${scope}`);
  }
}
