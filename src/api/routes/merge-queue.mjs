import { forbidden } from '#core/errors.mjs';
import { control, controls, lanes } from '#git/queue/merge.mjs';

import { requireAdmin } from '../auth/guard.mjs';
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
        queues.flatMap(queue => queue.entries.map(entry => entry.head))
      );
      const ids = queues.flatMap(queue =>
        queue.entries.flatMap(entry =>
          entry.state === 'removed' ? [entry.id] : [entry.id, entry.review]
        )
      );
      const labels = await ctx.services.jobs.mergeLabels([...new Set(ids)]);
      /** @type {Map<string,import('./landing-view.mjs').Viewed>} */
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
     * @param ctx - Daemon
     * @param request - Queue command
     */
    handler: async (ctx, request) => {
      const auth = authOf(request);
      const input = validate(controls, request.body, 'body');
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
