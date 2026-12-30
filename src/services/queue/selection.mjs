import { isVespiaryError, unavailable } from '#core/errors.mjs';

import { KEEPER } from '../review/followup-rules.mjs';
import { reviewPolicy } from '../review/policy.mjs';
import { automaticSpecs } from './automatic.mjs';
import { canRun } from './fleet.mjs';
import { fallbackInput, resolveTarget, routing } from './model.mjs';

/** @import { z } from 'zod' */
/** @import { Row } from '#store/types.d.ts' */
/** @import { Actor,Project,QueueDeps } from '../types.d.ts' */
/** @import { Settings } from '#config/types.d.ts' */
/** @import { enqueueSchema } from './enqueue.mjs' */

export const independentReview = Symbol('independentReview');

/** A check repair inherits the author's target unless the owner chose one.
 * @param {z.output<typeof enqueueSchema>} data - Job
 * @param {Settings['swarm']} swarm - Defaults
 * @param {Actor} actor - Creator
 * @param {Project} project - Job project
 * @returns {boolean} Whether the provider is automatic */
function choosesProvider(data, swarm, actor, project) {
  if (data.accountId || data.metadata.providerLocked) {
    return false;
  }
  if (actor.by === 'merge-queue' && data.metadata.repairFrom) {
    const review = /** @type {{fix?:unknown}|undefined} */ (
      project.providerOverrides.review
    );
    return !review?.fix;
  }
  return (
    !data.provider &&
    !data.model &&
    !data.effort &&
    !(data.kind === 'review' && swarm.review.provider)
  );
}

/** Track whether the queue can consider targets outside the fallback list.
 * @param {z.output<typeof enqueueSchema>} data - Job
 * @param {Actor} actor - Creator
 * @param {{swarm:Settings['swarm'],choose:boolean,project:Project,independent:boolean}} options - Selection policy
 * @returns {boolean} Whether routing is scheduler-owned
 */
function allowsAutomatic(data, actor, { swarm, choose, project, independent }) {
  return (
    actor.by === 'review-triage' ||
    (actor.by === 'review-autopilot' &&
      data.kind === 'review' &&
      (independent ||
        (!swarm.review.provider &&
          !reviewPolicy.parse(project.providerOverrides.review ?? {})
            .reviewer))) ||
    (choose && ['review-autopilot', 'merge-queue', KEEPER].includes(actor.by))
  );
}

/** Resolve an independent reviewer against its eligible satellite when the
 * primary has the provider disabled. Model and role validation still apply.
 * @param {QueueDeps} deps - Queue services
 * @param {Project} project - Review project
 * @param {Row} row - Job constraints and provider
 * @param {Parameters<typeof resolveTarget>[3]} input - Model and node preferences
 * @returns {ReturnType<typeof resolveTarget>} Validated target
 */
export const resolveIndependentTarget = (deps, project, row, input) =>
  resolveTarget(deps, project.providerOverrides, row.provider, {
    ...input,
    /** @param {Awaited<ReturnType<typeof resolveTarget>>} target - Validated target
     * @returns {Promise<boolean>} Whether an eligible satellite can use it
     */
    workerReady: target =>
      canRun(
        deps,
        { ...row, model: target.model, node_targets: target.targets },
        { remoteOnly: true }
      ),
  });

/** Choose a worker after applying the job's source and node restrictions.
 * @param {QueueDeps} deps - Services
 * @param {z.output<typeof enqueueSchema>} data - Job
 * @param {Actor} actor - Creator
 * @param {{project:Project,provider:string,mode:'rw'|'ro',independent:boolean,refusalRetry:boolean}} options - Effective defaults
 * @returns {Promise<Awaited<ReturnType<typeof resolveTarget>> & {provider:string,automatic:boolean}>} Checked provider and model */
export async function selectProvider(
  deps,
  data,
  actor,
  { project, provider, mode, independent, refusalRetry }
) {
  const input = { ...data, job: { kind: data.kind, mode } };
  const swarm = await deps.settings.get('swarm');
  const repair = actor.by === 'merge-queue' && data.metadata.hunkOnly === true;
  const choose = choosesProvider(data, swarm, actor, project);
  const automatic = allowsAutomatic(data, actor, {
    swarm,
    choose,
    project,
    independent,
  });
  const row = {
    provider,
    project_id: project.id,
    kind: data.kind,
    mode,
    labels: data.labels,
    node_affinity: data.nodeAffinity,
    account_id: data.accountId,
    accountFailover: data.accountFailover,
  };
  const managedReviewer =
    data.kind === 'review' &&
    (actor.by === 'review-triage' ||
      (actor.by === 'review-autopilot' && (independent || refusalRetry)));
  const resolve = managedReviewer
    ? resolveIndependentTarget(deps, project, row, input)
    : resolveTarget(deps, project.providerOverrides, provider, input);
  const target = await resolve;
  if ((choose && (automatic || swarm.fallbacks.length)) || repair) {
    const ready = await canRun(
      deps,
      { ...row, model: target.model, node_targets: target.targets },
      { allowBusy: repair }
    );
    if (!ready && repair) {
      throw unavailable(`No worker can run ${provider} for conflict repair`);
    }
    if (!ready) {
      const other = await alternative(deps, project, row, automatic);
      if (other) {
        return { ...other, automatic };
      }
    }
  }
  return { ...target, provider, automatic };
}

/** Resolve each alternative against the job's own role, pin and project.
 * @param {QueueDeps} deps - Queue services
 * @param {Project} project - Job project
 * @param {Row} row - Job constraints
 * @param {boolean} automatic - Service chooses the provider
 * @returns {Promise<(Awaited<ReturnType<typeof resolveTarget>> & {provider:string})|undefined>} First runnable target */
async function alternative(deps, project, row, automatic) {
  const config = await routing(deps.settings);
  let specs = config.swarm.fallbacks;
  if (automatic) {
    specs = await automaticSpecs(deps, config);
  }
  for (const spec of specs) {
    const { provider, ...input } = fallbackInput(config, spec);
    if (provider === row.provider) {
      continue;
    }
    try {
      const target = await resolveTarget(
        deps,
        project.providerOverrides,
        provider,
        {
          ...input,
          nodeAffinity: row.node_affinity,
          labels: row.labels,
          job: { kind: row.kind, mode: row.mode },
        }
      );
      const ready = await canRun(deps, {
        ...row,
        provider,
        model: target.model,
        node_targets: target.targets,
      });
      if (ready) {
        return { ...target, provider };
      }
    } catch (error) {
      if (!isVespiaryError(error) || error.code !== 'E_INVALID') {
        throw error;
      }
    }
  }
}
