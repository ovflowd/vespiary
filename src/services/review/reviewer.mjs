import { effort as level } from '#config/effort.mjs';
import { providerId } from '#config/fields.mjs';
import { isVespiaryError } from '#core/errors.mjs';
import { identity } from '#git/queue/model-identity.mjs';

import { inRotation } from '../account-selection.mjs';
import { automaticSpecs } from '../queue/automatic.mjs';
import { fallbackTarget } from '../queue/model.mjs';
import { pinProblem } from '../queue/pin.mjs';
import { refusedTarget, refusedTargets } from '../queue/refusal-targets.mjs';
import { independentReviewer } from './convergence.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Round } from './prompts.mjs' */
/** @import { z } from 'zod' */
/** @import { Context } from './autopilot.mjs' */

/** @typedef {{eligible:(model:string|undefined)=>boolean,first:string,preference:boolean}} WriterChoice */
/** @typedef {{provider:ReturnType<typeof providerId.parse>,model?:string|null,effort?:z.infer<typeof level>|null,accountId?:string|null}} ReviewerTarget */
/** @typedef {Row & {mode:'ro',labels:string[]}} ReviewJob */

/** Prefer independent configured targets without pinning an account or
 * overriding the normal lease-time availability checks.
 * @param {Context} ctx - Current work
 * @param {Round|undefined} prior - Original reviewer
 * @param {string|null} node - Child job affinity
 * @param {{offered?:boolean,choice?:WriterChoice}} [options] - Availability and queue fix constraints
 * @returns {Promise<ReviewerTarget|undefined>} An eligible reviewer
 */
export async function reviewer(
  ctx,
  prior,
  node,
  { offered = false, choice } = {}
) {
  const { deps, project, work, refused } = ctx;
  if (!prior && !refused && !choice) {
    return;
  }
  const swarm = await deps.settings.get('swarm');
  const providers = await deps.settings.get('providers');
  const candidates = await automaticSpecs(deps, { swarm, providers });
  const specs = new Set([...(choice ? [choice.first] : []), ...candidates]);
  const excluded = refused && refusedTargets(refused, prior);
  const job = {
    project_id: project.id,
    node_affinity: node,
    labels: [...new Set([...project.labels, ...work.labels])],
    kind: 'review',
    mode: /** @type {const} */ ('ro'),
  };
  const selected = await firstReviewer(ctx, job, specs, {
    prior,
    excluded,
    choice,
    swarm,
    providers,
    offered,
  });
  const { ready, waiting } = selected;
  if (ready) {
    return ready;
  }
  if (!refused && !choice) {
    const account = await anotherAccount(deps, prior, job, project);
    return account?.ready ? account.target : (waiting ?? account?.target);
  }
  return waiting;
}

/** @param {Context} ctx - Review work
 * @param {ReviewJob} job - Worker restrictions
 * @param {Iterable<string>} specs - Ordered targets
 * @param {Parameters<typeof fallbackTarget>[0] & {prior?:Round,excluded?:ReturnType<typeof refusedTargets>,choice?:WriterChoice,offered:boolean}} rules - Target restrictions and defaults
 * @returns {Promise<{ready?:ReviewerTarget,waiting?:ReviewerTarget}>} First ready reviewer or one that can wait
 */
async function firstReviewer(ctx, job, specs, rules) {
  /** @type {ReviewerTarget|undefined} */
  let waiting;
  for (const spec of specs) {
    const target = fallbackTarget(
      rules,
      ctx.project.providerOverrides,
      spec,
      job.node_affinity
    );
    const candidate = await reviewCandidate(ctx, job, target, {
      ...rules,
      spec,
    });
    if (!candidate) {
      continue;
    }
    const { ready, target: eligible } = candidate;
    if (ready || rules.choice?.preference) {
      return { ready: eligible };
    }
    if (!rules.offered) {
      waiting ??= eligible;
    }
  }
  return { waiting };
}

/** @param {Context} ctx - Review work
 * @param {ReviewJob} job - Worker restrictions
 * @param {ReturnType<typeof fallbackTarget>} target - Reviewer candidate
 * @param {{prior?:Round,excluded?:ReturnType<typeof refusedTargets>,choice?:WriterChoice,swarm:Parameters<typeof fallbackTarget>[0]['swarm'],spec:string}} rules - Target restrictions and defaults
 * @returns {Promise<{target:ReviewerTarget,ready:boolean}|undefined>} The candidate and its readiness
 */
async function reviewCandidate(ctx, job, target, rules) {
  const { deps, project, policy, refused } = ctx;
  const { prior, excluded, choice, swarm, spec } = rules;
  const provider = providerId.parse(target.provider);
  const { model, effort, problem } = target;
  if (
    problem ||
    !reviewAllowed({ provider, model }, { prior, excluded, choice })
  ) {
    return;
  }
  if (job.node_affinity) {
    const restriction = await pinProblem(
      deps,
      job.node_affinity,
      provider,
      job.labels
    );
    if (restriction) {
      return;
    }
  }
  const usesDefault = provider === (swarm.review.provider ?? swarm.provider);
  const pinned =
    usesDefault && !refused && !choice ? swarm.review.account : null;
  const levelOfEffort = level.parse(effort);
  const ready = await reviewerReadiness(
    deps,
    project,
    {
      ...job,
      provider,
      account_id: pinned,
      accountFailover: swarm.review.accountFailover,
    },
    { model, effort: levelOfEffort }
  );
  if (ready !== undefined) {
    const own = spec === choice?.first;
    return {
      ready,
      target: {
        provider,
        model,
        effort: own ? policy.reviewer?.effort : levelOfEffort,
      },
    };
  }
}

/** @param {{provider:string,model:string|null}} target - Candidate model
 * @param {{prior?:Round,excluded?:ReturnType<typeof refusedTargets>,choice?:WriterChoice}} rules - Independence and writer constraints
 * @returns {boolean} Whether the model may review the work
 */
function reviewAllowed({ provider, model }, { prior, excluded, choice }) {
  return (
    (!prior || independentReviewer(prior, { provider, model })) &&
    !refusedTarget(excluded, provider, model) &&
    (!choice ||
      choice.eligible(identity(model ? `${provider}:${model}` : provider)))
  );
}

/** @param {Context['deps']} deps - Services
 * @param {Context['project']} project - Review project
 * @param {Row & {mode:'ro',labels:string[]}} row - Job restrictions
 * @param {Pick<Parameters<Context['deps']['queue']['resolveIndependentTarget']>[2],'model'|'effort'>} choice - Review model
 * @returns {Promise<boolean|undefined>} Readiness, or undefined for an invalid target
 */
async function reviewerReadiness(deps, project, row, choice) {
  try {
    const target = await deps.queue.resolveIndependentTarget(project, row, {
      ...choice,
      nodeAffinity: row.node_affinity,
      labels: row.labels,
      job: { kind: 'review', mode: row.mode },
    });
    return deps.queue.canRun({
      ...row,
      model: target.model,
      node_targets: target.targets,
    });
  } catch (error) {
    if (!isVespiaryError(error) || error.code !== 'E_INVALID') {
      throw error;
    }
  }
}

/** @param {Context['deps']} deps - Services
 * @param {Round|undefined} prior - Original reviewer
 * @param {Row & {mode:'ro',labels:string[]}} job - Node and role restrictions
 * @param {Context['project']} project - Review project
 * @returns {Promise<{target:{provider:ReturnType<typeof providerId.parse>,model:string|null,
 * accountId:string},ready:boolean}|undefined>} Another configured account and its readiness. */
async function anotherAccount(deps, prior, job, project) {
  if (!prior?.provider || !prior.accountId) {
    return;
  }
  const provider = providerId.parse(prior.provider);
  const model = prior.model ?? null;
  const readyAccounts = await deps.accounts.candidates(provider);
  const accounts = await deps.accounts.list({ provider, enabled: true });
  const readyIds = new Set(readyAccounts.map(account => account.id));
  const candidates = [
    ...readyAccounts,
    ...accounts.filter(
      account => inRotation(account) && !readyIds.has(account.id)
    ),
  ];
  /** @type {Awaited<ReturnType<typeof anotherAccount>>} */
  let waiting;
  for (const account of candidates) {
    const target = {
      provider,
      model,
      accountId: account.id,
    };
    if (!independentReviewer(prior, target)) {
      continue;
    }
    const ready = await reviewerReadiness(
      deps,
      project,
      { ...job, provider, account_id: account.id },
      { model }
    );
    if (ready) {
      return { target, ready };
    }
    if (ready === false) {
      waiting ??= { target, ready };
    }
  }
  return waiting;
}
