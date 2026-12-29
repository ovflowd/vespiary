import { isGranted } from '#access/groups.mjs';
import { assertConfirmed, counted, shown } from '#access/sensitive.mjs';
import { forbidden } from '#core/errors.mjs';
import { NEEDS_OWNER, withoutPasskeys } from '#git/queue/approvals.mjs';
import { OPERATORS } from '#git/queue/constants.mjs';
import {
  control,
  controls,
  projectActions,
  publicActions,
} from '#git/queue/control.mjs';
import { lanes } from '#git/queue/merge.mjs';
import { policyFor } from '#git/queue/policy.mjs';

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
     * @returns {Promise<QueueView[]>}
     * Entries include check status and available owner decisions.
     */
    async handler(ctx, request) {
      const all = await lanes(ctx);
      const queues = operated(authOf(request), all);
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
    preHandler: requireAction([...OPERATORS]),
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
      const { project, owner } = await assertMayCommand(ctx, auth, input);
      if (LANDS.has(input.action)) {
        const automatic = await landsAlone(ctx, input);
        const sentence = landingSentence(input, automatic);
        // A standing approval stays an owner's: it lands without asking.
        await assertLandingConfirmed(ctx, auth, sentence, {
          project: input.action === 'grant' ? undefined : project,
          permission: input.action === 'approve' ? 'land' : 'manage',
        });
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
        owner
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
 * Throws unless the caller is an owner, or has the permission in the project,
 * in a browser session that confirmed with its passkey in the last ten minutes.
 * Tokens and the CLI socket never pass.
 *
 * @param {ModuleContext} ctx - Daemon
 * @param {Auth} auth - Request identity
 * @param {string} sentence - What would happen, for the prompt
 * @param {object} [needs] - What else than being an owner lets somebody do it
 * @param {{ id: string, name: string }} [needs.project] - Where; none for what
 * only an owner may
 * @param {'land' | 'manage'} [needs.permission] - The permission there
 * @param {number} [needs.now] - As of `assertConfirmed`
 * @returns {Promise<void>}
 */
export async function assertLandingConfirmed(
  ctx,
  auth,
  sentence,
  { project, permission = 'land', now } = {}
) {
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
