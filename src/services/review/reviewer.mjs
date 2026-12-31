import { effort as level } from '#config/effort.mjs';
import { providerId } from '#config/fields.mjs';
import { identity } from '#git/queue/model-identity.mjs';
import { roleProblem } from '#providers/roles.mjs';

import { jobLabels } from '../queue/metadata.mjs';
import { fallbackTarget } from '../queue/model.mjs';
import { pinProblem } from '../queue/pin.mjs';
import {
  refusedTarget,
  refusedTargets,
  reviewCandidateSpecs,
} from '../queue/refusal-targets.mjs';
import { independentReviewer } from './convergence.mjs';

/** @import {z} from 'zod' */
/** @import {Context} from './autopilot.mjs' */
/** @import {Round} from './prompts.mjs' */
/** @import {Fit} from '../queue/runner-fit.mjs' */

/** A policy retry leaves availability to lease routing, which replaces the
 * provider there, and only checks a pin. Every other choice needs a node that
 * can run it, as nothing else would replace it.
 * @param {Pick<Context, 'deps'|'project'|'work'|'refused'>} ctx - Child job routing
 * @param {string|null} node - Child job affinity
 * @param {boolean} offered - Do not wait for a usage limit either
 * @returns {Promise<(provider: string) => Promise<Fit>>} Whether a provider fits
 * the child
 */
async function providerFit(ctx, node, offered) {
  const { deps, project, work, refused } = ctx;
  if (!refused) {
    return deps.queue.runnerFit({
      project,
      labels: jobLabels(work, project.labels),
      affinity: node,
      offered,
    });
  }
  const labels = [...work.labels, ...project.labels];
  return async provider => {
    if (!node) {
      return 'now';
    }
    const problem = await pinProblem(deps, node, provider, labels);
    return problem ? undefined : 'now';
  };
}

/** Prefer independent configured targets without pinning an account or
 * overriding the normal lease-time availability checks.
 * @param {Context} ctx - Current work
 * @param {Round|undefined} prior - Original reviewer
 * @param {string|null} node - Child job affinity
 * @param {{offered?:boolean,choice?:{eligible:(model:string|undefined)=>boolean,first:string},declined:Set<string|undefined>}} options - Skip providers at a usage limit, queue fix constraints, and providers that declined this commit
 * @returns {Promise<{ provider: ReturnType<typeof providerId.parse>, model?: string | null, effort?:
 * z.infer<typeof level> | null, accountId?: string | null } | undefined>} A reviewer
 * independent of the prior one, if configured. */
export async function reviewer(
  ctx,
  prior,
  node,
  { offered = false, choice, declined }
) {
  const { deps, project, refused, policy } = ctx;
  if (![prior, refused, choice, declined.size].some(Boolean)) {
    return;
  }
  const swarm = await deps.settings.get('swarm');
  const providers = await deps.settings.get('providers');
  const accounts = await deps.accounts.list();
  const candidates = reviewCandidateSpecs({ swarm, providers }, accounts);
  const specs = [
    ...new Set([...(choice ? [choice.first] : []), ...candidates]),
  ];
  const fits = await providerFit(ctx, node, offered);
  const rules = {
    settings: { swarm, providers },
    overrides: project.providerOverrides,
    accounts,
    node,
    fits,
    prior,
    excluded: refused && refusedTargets(refused),
    eligible: choice?.eligible,
    declined,
  };
  const found = await firstUsable(deps, othersFirst(specs, prior), rules);
  if (found) {
    // The configured reviewer keeps its effort.
    const own = found.spec === choice?.first;
    return own
      ? { ...found.target, effort: policy.reviewer?.effort }
      : found.target;
  }
  if (prior && ![refused, choice].some(Boolean)) {
    return sameModel(deps, prior, rules);
  }
}

/** Another provider comes before another model of the prior reviewer's.
 * @param {string[]} specs - Candidates in configured order
 * @param {Round|undefined} prior - Original reviewer
 * @returns {string[]} The candidates, those of its provider last */
function othersFirst(specs, prior) {
  const repeats = /** @type {(spec: string) => number} */ (
    spec => Number(spec.split(':', 1)[0] === prior?.provider)
  );
  return specs.toSorted((a, b) => repeats(a) - repeats(b));
}

/** A provider that a node can run now comes before one that has to wait.
 * @param {Context['deps']} deps - Services
 * @param {string[]} specs - Candidates, preferred first
 * @param {Selection} rules - What a reviewer has to satisfy
 * @returns {Promise<{spec:string,target:NonNullable<Awaited<ReturnType<typeof usableTarget>>>['target']}|undefined>} The chosen candidate */
async function firstUsable(deps, specs, rules) {
  let waiting;
  for (const spec of specs) {
    const found = await usableTarget(deps, spec, rules);
    if (found?.fit === 'now') {
      return { spec, target: found.target };
    }
    if (found) {
      waiting ??= { spec, target: found.target };
    }
  }
  return waiting;
}

/** @typedef {{settings:Parameters<typeof fallbackTarget>[0],overrides:Parameters<typeof fallbackTarget>[1],accounts:{provider:string}[],node:string|null,fits:Awaited<ReturnType<typeof providerFit>>,prior:Round|undefined,excluded:ReturnType<typeof refusedTargets>|undefined,eligible:((model:string|undefined)=>boolean)|undefined,declined:Set<string|undefined>}} Selection */

/** @param {Context['deps']} deps - Services
 * @param {string} spec - Provider and optional model
 * @param {Selection} rules - What a reviewer has to satisfy
 * @returns {Promise<{ target: { provider: ReturnType<typeof providerId.parse>, model: string | null, effort: z.infer<typeof level> | null }, fit: Fit } | undefined>} The target, if it may review */
async function usableTarget(deps, spec, rules) {
  const { settings, overrides, accounts, node, fits } = rules;
  const target = fallbackTarget(settings, overrides, spec, node);
  const provider = providerId.parse(target.provider);
  if (rules.declined.has(provider)) {
    return;
  }
  if (accounts.some(account => account.provider === provider)) {
    const available = await deps.accounts.candidates(provider);
    if (!available.length) {
      return;
    }
  }
  const { model, effort, problem } = target;
  const { prior, excluded, eligible } = rules;
  if (
    problem ||
    !writerFree(eligible, provider, model) ||
    !reviewModel(prior, excluded, settings.providers, { provider, model })
  ) {
    return;
  }
  const fit = await fits(provider);
  if (fit) {
    return { target: { provider, model, effort: level.parse(effort) }, fit };
  }
}

/** @param {((model:string|undefined)=>boolean)|undefined} eligible - Queue writer constraint
 * @param {string} provider - Candidate provider
 * @param {string|null} model - Candidate model
 * @returns {boolean} Whether the model wrote none of the work */
const writerFree = (eligible, provider, model) =>
  !eligible || eligible(identity(model ? `${provider}:${model}` : provider));

/**
 * @param {Round|undefined} prior - Original reviewer for a dispute or triage
 * @param {ReturnType<typeof refusedTargets>|undefined} excluded - Refused targets
 * @param {Parameters<typeof roleProblem>[1]['providers']} providers - Provider settings
 * @param {{provider:string,model:string|null}} target - Candidate model
 * @returns {boolean} Whether the model is eligible to review
 */
const reviewModel = (prior, excluded, providers, { provider, model }) =>
  (!prior || independentReviewer(prior, { provider, model })) &&
  !refusedTarget(excluded, provider, model) &&
  !roleProblem(provider, { providers, model, role: 'review', jobMode: 'ro' });

/**
 * @param {Context['deps']} deps - Services
 * @param {Round} prior - Original reviewer
 * @param {Pick<Selection,'settings'|'fits'|'declined'>} rules - Provider settings, node constraints and providers that declined
 * @returns {ReturnType<typeof anotherAccount>} The same model on another account
 */
async function sameModel(deps, prior, { settings, fits, declined }) {
  const previous = providerId.safeParse(prior.provider);
  if (
    !previous.success ||
    declined.has(previous.data) ||
    !settings.providers[previous.data].enabled
  ) {
    return;
  }
  const compatible = await fits(previous.data);
  if (compatible) {
    return anotherAccount(deps, prior);
  }
}

/** @param {Context['deps']} deps - Services
 * @param {Round} prior - Original reviewer
 * @returns {Promise<{ provider: ReturnType<typeof providerId.parse>, model: string | null | undefined,
 * accountId: string } | undefined>} Same provider and model under another
 * account. */
async function anotherAccount(deps, prior) {
  if (prior.provider && prior.accountId) {
    const provider = providerId.parse(prior.provider);
    const candidates = await deps.accounts.candidates(provider);
    const account = candidates.find(item =>
      independentReviewer(prior, {
        provider,
        model: prior.model ?? null,
        accountId: item.id,
      })
    );
    if (account) {
      return { provider, model: prior.model, accountId: account.id };
    }
  }
}
