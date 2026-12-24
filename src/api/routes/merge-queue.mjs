import { forbidden } from '#core/errors.mjs';
import { control, controls, lanes } from '#git/queue/merge.mjs';

import { requireAdmin } from '../auth/guard.mjs';
import { isPersonToken } from '../auth/rights.mjs';
import { authOf, batchAudit, validate } from '../helpers.mjs';
import { landingView } from './landing-view.mjs';

/** @import {Auth,RouteSpec} from '../types.d.ts' */

/** Whether a caller acts as an owner of the queue, over HTTP and MCP alike: a
 * passkey session or the server's own socket does, a token never.
 * @param {Pick<Auth,'via'>} auth - Request identity */
export const ownsQueue = auth => auth.via !== 'token';

/** @type {RouteSpec[]} */
export const MERGE_ROUTES = [
  {
    method: 'GET',
    url: '/merge-queue',
    preHandler: requireAdmin(),
    /**
     * Lists queues.
     * @param ctx - Daemon
     * @param request - Who looks at them
     */
    async handler(ctx, request) {
      const queues = await lanes(ctx);
      const results = await ctx.services.ci.results(
        queues.flatMap(q => q.entries.map(e => e.head))
      );
      const ids = queues.flatMap(q =>
        q.entries.flatMap(e =>
          e.state === 'removed' ? [e.id] : [e.id, e.review]
        )
      );
      const labels = await ctx.services.jobs.mergeLabels([...new Set(ids)]);
      const refused = await readRefusals(ctx, queues);
      /** @type {Map<string,import('./landing-view.mjs').Viewed>} */
      const views = new Map();
      for (const q of queues) {
        for (const e of q.entries) {
          if (e.state === 'needs decision') {
            const view = await landingView(ctx, authOf(request), q, e);
            views.set(q.key + e.id, view);
          }
        }
      }
      return queues.map((q, i) => ({
        ...q,
        // Approved work goes to the first branch of its project.
        refused: refused.filter(
          r => i === queues.findIndex(other => other.project === r.project)
        ),
        entries: q.entries.map(e => ({
          ...e,
          ...views.get(q.key + e.id),
          ci: results.get(q.project + e.head),
          title: labels.get(e.id)?.title,
          parentId: labels.get(e.id)?.parentId,
          verdict: labels.get(e.review)?.verdict,
        })),
      }));
    },
  },
  {
    method: 'POST',
    url: '/merge-queue',
    preHandler: requireAdmin(),
    // A landing keeps its own rule (`consumePasskey`), with no second step.
    sensitive: { lines: ['landing'] },
    /**
     * Changes the queue.
     * @param ctx - Daemon
     * @param request - Queue command
     */
    handler: async (ctx, request) => {
      const auth = authOf(request);
      const input = validate(controls, request.body, 'body');
      if (['approve', 'grant', 'reconcile'].includes(input.action)) {
        await consumePasskey(ctx, auth);
      }
      // A program is named as itself. What it adds still counts as the work
      // of its person (`contributors`), who may not approve landing it.
      const actor =
        auth.personId && !isPersonToken(auth)
          ? `person:${auth.personId}`
          : auth.actor;
      const inspection = await control(
        ctx,
        {
          ...input,
          batch: batchAudit(request),
          behind: { actorPersonId: auth.personId, tokenId: auth.tokenId },
        },
        actor,
        ownsQueue(auth)
      );
      return inspection ?? { ok: true };
    },
  },
];
/** @param {import('#src/types.d.ts').ModuleContext} ctx - Daemon
 * @param {Awaited<ReturnType<typeof lanes>>} queues - Every queue
 * @returns Approved work outside the queues, which must not hide them if it fails */
async function readRefusals(ctx, queues) {
  try {
    return await ctx.services.jobs.refusals(queues);
  } catch (err) {
    ctx.log.warn({ err }, 'Could not read why the merge queue refused work');
    return [];
  }
}
/** Limit each fresh owner sign-in to one landing authorization, including
 * concurrent decisions on different nodes.
 * @param {import('#src/types.d.ts').ModuleContext} ctx - Daemon
 * @param {import('../types.d.ts').Auth} auth - Request identity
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
