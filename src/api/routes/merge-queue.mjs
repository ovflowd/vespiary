import { z } from 'zod';

import { isGranted } from '#access/groups.mjs';
import { assertConfirmed, counted, shown } from '#access/sensitive.mjs';
import { baseBranch } from '#config/sections/merge-queue.mjs';
import { forbidden, isVespiaryError } from '#core/errors.mjs';
import {
  qualifiedBranchName,
  queueAddress,
} from '#git/branches/work-target.mjs';
import { NEEDS_OWNER, withoutPasskeys } from '#git/queue/approvals.mjs';
import { OPERATORS } from '#git/queue/constants.mjs';
import {
  control,
  controls,
  inspectFailed,
  projectActions,
  publicActions,
} from '#git/queue/control.mjs';
import { grantReviews } from '#git/queue/grant-reviews.mjs';
import { lanes } from '#git/queue/merge.mjs';
import { policyFor } from '#git/queue/policy.mjs';
import { grantScope } from '#git/queue/standing-grant.mjs';
import { laneWithPolicy, readWorkLane } from '#git/queue/state.mjs';
import { grantChecks } from '#git/required-reader.mjs';
import { noteTokenLanding } from '#services/token-landings.mjs';

import { batchAudit } from '../audit.mjs';
import { authOf } from '../auth/caller.mjs';
import { requireAction } from '../auth/guard.mjs';
import {
  assertMayIn,
  isPerson,
  isPersonToken,
  principalOf,
} from '../auth/rights.mjs';
import { visibleJob, visibleProject } from '../auth/scope/visibility.mjs';
import { validate } from '../validation.mjs';
import { landingView } from './landing-view.mjs';
import { assertTokenMayLand, commandCaller } from './token-landing.mjs';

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

/** The commands that keep a queue running, besides those anybody may give. */
const RUNS = new Set([
  'pause',
  'resume',
  'retry',
  'retry-failed',
  'remove-failed',
  'revoke',
  'inspect',
]);

/** The commands that land or let land, with a passkey. */
const LANDS = new Set(['approve', 'grant', 'reconcile', 'withdraw-rejection']);

/**
 * The queues of the projects where a caller may change one.
 *
 * @param {Auth} auth - The caller
 * @param {QueueLane[]} queues - Every queue
 * @returns {QueueLane[]} All of them for an owner
 */
export const operated = (auth, queues) =>
  auth.role === 'admin'
    ? queues
    : queues.filter(queue =>
        OPERATORS.some(permission =>
          isGranted(principalOf(auth), permission, {
            id: queue.project,
            name: queue.name,
          })
        )
      );

/**
 * Refuses a command the caller may not give in the project it is about, and
 * says whether the queue takes it as an owner's. A token is none. Who may land
 * is asked apart (`assertLandingConfirmed`).
 *
 * @param {Pick<RouteContext,'services'>} ctx - Daemon
 * @param {Auth} auth - The caller
 * @param {output<typeof controls>} input - The command
 * @returns {Promise<{ project?: { id: string, name: string }, owner: boolean }>}
 * The project, none for an owner of Vespiary, and whether it is an owner's
 * command
 */
export const assertMayCommand = async (ctx, auth, { action, id }) => {
  // An owner passes every check here, and what does not exist is for the
  // queue to say, after the passkey.
  if (auth.role === 'admin') {
    return { project: undefined, owner: ownsQueue(auth) };
  }

  const { services } = ctx;
  let ref = id;

  if (!projectActions.has(action)) {
    const job = await visibleJob(services, auth, id);
    ref = job.projectId;
  }

  const project = await visibleProject(services, auth, ref);
  const manages =
    isPerson(auth) && isGranted(principalOf(auth), 'manage', project);

  if (publicActions.has(action)) {
    assertMayIn(auth, [...OPERATORS], project);

    return { project, owner: ownsQueue(auth) && manages };
  }

  if (RUNS.has(action)) {
    assertMayIn(auth, ['operate', 'manage'], project);
  } else if (!LANDS.has(action)) {
    assertMayIn(auth, 'manage', project);
  }

  return { project, owner: ownsQueue(auth) };
};

export const mergeQueueQuery = z.object({
  grantProject: z.string().min(1).max(100).optional(),
  grantBase: baseBranch.optional(),
});
/** @type {RouteSpec[]} */
export const MERGE_ROUTES = [
  {
    method: 'GET',
    url: '/merge-queue',
    preHandler: requireAction([...OPERATORS]),
    /**
     * Lists queues.
     * @param {RouteContext} ctx - Daemon
     * @param {FastifyRequest} request - Who looks at them
     * @returns {Promise<(QueueView & {grantPreview?: Awaited<ReturnType<typeof grantPreview>>})[]>}
     * Entries include check status and available owner decisions.
     */
    async handler(ctx, request) {
      const query = validate(mergeQueueQuery, request?.query, 'query');
      const auth = authOf(request);
      const all = await lanes(ctx);
      const queues = operated(auth, all);
      const selected = queues.find(
        queue =>
          queue.project === query.grantProject && queue.base === query.grantBase
      );
      const preview = await previewOf(ctx, auth, selected);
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
          const view = await landingView(ctx, auth, queue, entry);
          views.set(queue.key + entry.id, view);
        }
      }

      return queues.map(queue => ({
        ...withoutPasskeys(queue),
        ...(queue === selected && { grantPreview: preview }),
        refused: refused.filter(
          r => queue.project === r.project && queue.base === r.base
        ),
        entries: withoutPasskeys(queue).entries.map(entry => {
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
    preHandler: requireAction([...OPERATORS]),
    // Asked in the handler (`assertLandingConfirmed`): only some commands
    // land, and the CLI on the server is refused them too.
    sensitive: { lines: ['landing'] },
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
      const { project, owner } = await assertMayCommand(ctx, auth, input);
      // Listing what a command would change needs the same rights as giving it.
      if (input.previewFailed) {
        return inspectFailed(ctx, input, owner);
      }
      if (LANDS.has(input.action)) {
        const automatic = await landsAlone(ctx, input);
        const queued = await jobQueueBase(ctx, input);
        input.base = queued;
        const sentence = landingSentence(input, automatic);
        // A standing approval stays an owner's: it lands without asking.
        await assertLandingConfirmed(ctx, auth, sentence, {
          project: input.action === 'grant' ? undefined : project,
          permission: input.action === 'approve' ? 'land' : 'manage',
          token: input.action === 'approve',
        });
      }
      const { actor, passkey, byToken } = commandCaller(auth, input.action);
      const inspection = await control(
        ctx,
        {
          ...input,
          passkey,
          batch: batchAudit(request),
          behind: { actorPersonId: auth.personId, tokenId: auth.tokenId },
        },
        actor,
        owner || byToken
      );
      if (byToken) {
        await noteTokenLanding(ctx, auth, input.id);
      }
      return inspection ?? { ok: true };
    },
  },
];
/** @param {RouteContext} ctx - Daemon
 * @param {Auth} auth - Who wants the preview
 * @param {QueueLane|undefined} selected - Target branch, if requested
 * @returns {ReturnType<typeof grantPreview>} Preview of the selected target */
const previewOf = async (ctx, auth, selected) =>
  selected && grantPreview(ctx, auth, selected);

/**
 * @param {RouteContext} ctx - Daemon
 * @param {Auth} auth - Owner viewing the grant
 * @param {QueueLane} queue - Queue just displayed
 * @returns {Promise<{reviews: Awaited<ReturnType<typeof grantReviews>>, github: Awaited<ReturnType<typeof grantChecks>>}|undefined>} Current coverage and branch status
 */
async function grantPreview(ctx, auth, queue) {
  // Only an owner can give the grant, unlike seeing the queue.
  if (
    auth.role !== 'admin' ||
    auth.via !== 'web' ||
    !auth.credentialId ||
    !auth.personId
  ) {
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
/**
 * Throws unless the caller is an owner, or has the permission in the project,
 * in a browser session whose passkey confirmation still counts.
 * The CLI socket never passes, and a token only to approve (`needs.token`).
 *
 * @param {ModuleContext} ctx - Daemon
 * @param {Auth} auth - Request identity
 * @param {string} sentence - What would happen, for the prompt
 * @param {object} [needs] - What else than being an owner lets somebody do it
 * @param {{ id: string, name: string }} [needs.project] - Where; none for what
 * only an owner may
 * @param {'land' | 'manage'} [needs.permission] - The permission there
 * @param {number} [needs.now] - As of `assertConfirmed`
 * @param {boolean} [needs.token] - Whether it approves one landing, which a
 * person's own token may too
 * @returns {Promise<void>}
 */
export async function assertLandingConfirmed(
  ctx,
  auth,
  sentence,
  { project, permission = 'land', now, token = false } = {}
) {
  if (token && isPersonToken(auth)) {
    assertTokenMayLand(auth, project);
    await ctx.services.tokenGuard.sensitive(auth, {
      line: 'landing',
      sentence,
    });
    return;
  }
  const held =
    auth.role === 'admin' ||
    (auth.via === 'web' &&
      project !== undefined &&
      isGranted(principalOf(auth), permission, project));

  // No passkey helps without that, or in a session of nobody.
  if (!held || (auth.via === 'web' && !(auth.personId && auth.credentialId))) {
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
 * Whether a command gives a grant without an end. What does not exist is for
 * the queue to say, after the passkey.
 *
 * @param {ModuleContext} ctx - Daemon
 * @param {output<typeof controls>} input - The command
 * @returns {Promise<boolean>} True for a project that lands automatically
 */
const landsAlone = async (ctx, { action, id }) => {
  if (action !== 'grant') {
    return false;
  }
  const project = await ctx.services.projects.find(id);

  if (!project) {
    return false;
  }
  const { approvalMode } = await policyFor(ctx, project);

  return approvalMode === 'automatic';
};

/**
 * The branch of the queue a command about a job goes to when it names none, so
 * that the prompt says where it lands. What cannot be told is for the queue to
 * say, after the passkey.
 *
 * @param {ModuleContext} ctx - Daemon
 * @param {output<typeof controls>} input - The command
 * @returns {Promise<string|undefined>} The branch
 */
const jobQueueBase = async (ctx, { action, id, base }) => {
  if (base !== undefined || projectActions.has(action)) {
    return base;
  }
  try {
    const job = await ctx.services.jobs.get(id);
    const project = await ctx.services.projects.get(job.projectId);
    const lane = await readWorkLane(ctx, project, id);
    return lane.base;
  } catch (error) {
    if (isVespiaryError(error)) {
      return;
    }
    throw error;
  }
};

/**
 * What a command of the queue lands or lets land, as a sentence says it.
 *
 * @param {output<typeof controls>} input - The command
 * @param {boolean} automatic - Whether a grant lasts until revoked
 * @returns {string} The sentence
 */
const landingSentence = (input, automatic) => {
  const { action, id, base, hours, outcome, includeWaiting } = input;
  const target = base ? ` on ${shown(base)}` : '';

  if (action === 'grant') {
    const limited = hours ? ` for ${counted(hours, 'hour')}` : '';
    const time = automatic ? ' until somebody revokes it' : limited;
    const waiting = includeWaiting ? ', including the work that waits now' : '';

    return `Let the merge queue of ${shown(id)} land${target} without asking${time}${waiting}`;
  }

  if (action === 'withdraw-rejection') {
    return `Take back the rejection of ${shown(id)}${target}, so it can be approved`;
  }

  return action === 'approve'
    ? `Land the tested work of ${shown(id)}${target}`
    : `Record the landing of ${shown(id)}${target} as ${outcome ?? 'settled'}`;
};
