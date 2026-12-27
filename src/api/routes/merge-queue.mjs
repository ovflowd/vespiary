import { assertConfirmed, counted, shown } from '#access/sensitive.mjs';
import { forbidden } from '#core/errors.mjs';
import { NEEDS_OWNER, withoutPasskeys } from '#git/queue/approvals.mjs';
import { control, controls } from '#git/queue/control.mjs';
import { lanes } from '#git/queue/merge.mjs';

import { batchAudit } from '../audit.mjs';
import { authOf } from '../auth/caller.mjs';
import { requireAdmin } from '../auth/guard.mjs';
import { isPersonToken } from '../auth/rights.mjs';
import { validate } from '../validation.mjs';
import { landingView } from './landing-view.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Viewed } from './landing-view.mjs' */
/** @import { FastifyRequest } from 'fastify' */
/** @import { Auth, RouteContext, RouteSpec } from '../types.d.ts' */
/** @import { output } from 'zod' */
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
     * @returns {Promise<QueueView[]>}
     * Entries include check status and available owner decisions.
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

      return queues.map(withoutPasskeys).map((queue, i) => ({
        ...queue,
        // Approved work goes to the first branch of its project.
        refused: refused.filter(
          r => i === queues.findIndex(other => other.project === r.project)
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
    // Asked in the handler (`assertLandingConfirmed`): only some commands
    // land, and the CLI on the server is refused them too.
    sensitive: { lines: ['landing'] },
    /**
     * Changes the queue.
     * @param {RouteContext} ctx - Daemon
     * @param {FastifyRequest} request - Queue command
     * @returns {Promise<NonNullable<Awaited<ReturnType<typeof control>>> | { ok: boolean }>}
     * Inspection details when available, otherwise an acknowledgement.
     */
    handler: async (ctx, request) => {
      const auth = authOf(request);
      const input = validate(controls, request.body, 'body');
      const lands = ['approve', 'grant', 'reconcile', 'withdraw-rejection'];
      if (lands.includes(input.action)) {
        await assertLandingConfirmed(ctx, auth, landingSentence(input));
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
          passkey: auth.confirmedWith ?? undefined,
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
/**
 * @param {ModuleContext} ctx - Daemon
 * @param {Awaited<ReturnType<typeof lanes>>} queues - Every queue
 * @returns {ReturnType<ModuleContext['services']['jobs']['refusals']>} Approved
 * work outside the queues, which must not hide them if it fails
 */
async function readRefusals(ctx, queues) {
  try {
    return await ctx.services.jobs.refusals(queues);
  } catch (err) {
    ctx.log.warn({ err }, 'Could not read why the merge queue refused work');
    return [];
  }
}
/**
 * Throws unless the caller is an owner in a browser session that confirmed
 * with its passkey in the last ten minutes. Tokens and the CLI socket never
 * pass.
 *
 * @param {ModuleContext} ctx - Daemon
 * @param {Auth} auth - Request identity
 * @param {string} sentence - What would happen, for the prompt
 * @param {number} [now] - As of `assertConfirmed`
 * @returns {Promise<void>}
 */
export async function assertLandingConfirmed(ctx, auth, sentence, now) {
  // No passkey helps somebody who is no owner, or a session of nobody.
  if (
    auth.role !== 'admin' ||
    (auth.via === 'web' && !(auth.personId && auth.credentialId))
  ) {
    throw forbidden(NEEDS_OWNER);
  }
  await assertConfirmed(
    ctx,
    auth,
    { line: 'landing', sessionOnly: true, sentence },
    now
  );
}

/**
 * What a command of the queue lands or lets land, as a sentence says it.
 *
 * @param {output<typeof controls>} input - The command
 * @returns {string} The sentence
 */
const landingSentence = ({ action, id, base, hours, outcome }) => {
  const target = base ? ` on ${shown(base)}` : '';

  if (action === 'grant') {
    const time = hours ? ` for ${counted(hours, 'hour')}` : '';

    return `Let the merge queue of ${shown(id)} land${target} without asking${time}`;
  }

  if (action === 'withdraw-rejection') {
    return `Take back the rejection of ${shown(id)}${target}, so it can be approved`;
  }

  return action === 'approve'
    ? `Land the tested work of ${shown(id)}${target}`
    : `Record the landing of ${shown(id)}${target} as ${outcome ?? 'settled'}`;
};
