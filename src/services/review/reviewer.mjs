import { effort as level } from '#config/effort.mjs';
import { providerId } from '#config/fields.mjs';
import { identity } from '#git/queue/model-identity.mjs';
import { roleProblem } from '#providers/roles.mjs';

import { jobLabels } from '../queue/metadata.mjs';
import { fallbackTarget } from '../queue/model.mjs';
import {
  refusedTarget,
  refusedTargets,
  reviewCandidateSpecs,
  setReviewer,
} from '../queue/refusal-targets.mjs';
import { independentReviewer } from './convergence.mjs';

/** @import {z} from 'zod' */
/** @import {Context} from './autopilot.mjs' */
/** @import {Round} from './prompts.mjs' */
/** @import {Fit} from '../queue/runner-fit.mjs' */

/**
 * @param {Pick<Context, 'deps'|'project'|'work'>} ctx - Child job routing
 * @param {string|null} node - Child job affinity
 * @param {{offered:boolean,set:string|undefined}} options - Whether a usage
 * limit rules a provider out, and the review provider a person set
 * @returns {Promise<(provider: string) => Promise<Fit>>} Whether a provider fits
 * the child
 */
async function providerFit({ deps, project, work }, node, { offered, set }) {
  const labels = jobLabels(work, project.labels);
  const draft = { project, labels, affinity: node, offered };
  const fits = await deps.queue.runnerFit(draft);
  if (!offered || !set) {
    return fits;
  }
  // The set provider is worth waiting for, also after a report it failed.
  const waits = await deps.queue.runnerFit({ ...draft, offered: false });
  return provider => (provider === set ? waits : fits)(provider);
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
  const set = setReviewer(swarm, project)?.provider;
  const candidates = reviewCandidateSpecs(
    { swarm, providers },
    accounts,
    project
  );
  const specs = [
    ...new Set([...(choice ? [choice.first] : []), ...candidates]),
  ];
  const fits = await providerFit(ctx, node, { offered, set });
  const rules = {
    set,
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
  // With none set, another provider comes before another model of the prior's.
  const ordered = set ? specs : othersFirst(specs, prior);
  const found = await firstUsable(deps, ordered, rules);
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

/** The set review provider comes before any other, also while it has to wait.
 * Within that, what a node can run now comes first.
 * @param {NonNullable<Awaited<ReturnType<typeof usableTarget>>>} found - Candidate
 * @param {string|undefined} set - Review provider a person set
 * @returns {number} Its place, the lowest is best */
function rank({ target, fit }, set) {
  const leaves = set && target.provider !== set ? 2 : 0;
  return leaves + (fit === 'now' ? 0 : 1);
}

/**
 * @param {Context['deps']} deps - Services
 * @param {string[]} specs - Candidates, preferred first
 * @param {Selection} rules - What a reviewer has to satisfy
 * @returns {Promise<{spec:string,rank:number,target:NonNullable<Awaited<ReturnType<typeof usableTarget>>>['target']}|undefined>} The chosen candidate */
async function firstUsable(deps, specs, rules) {
  let best;
  for (const spec of specs) {
    const found = await usableTarget(deps, spec, rules);
    if (!found) {
      continue;
    }
    const place = rank(found, rules.set);
    if (!best || place < best.rank) {
      best = { spec, rank: place, target: found.target };
    }
    if (place === 0) {
      break;
    }
  }
  return best;
}

/** @typedef {{set:string|undefined,settings:Parameters<typeof fallbackTarget>[0],overrides:Parameters<typeof fallbackTarget>[1],accounts:{provider:string}[],node:string|null,fits:Awaited<ReturnType<typeof providerFit>>,prior:Round|undefined,excluded:ReturnType<typeof refusedTargets>|undefined,eligible:((model:string|undefined)=>boolean)|undefined,declined:Set<string|undefined>}} Selection */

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
  // The nodes' reports say when the set provider is at a limit: stay with it.
  const own = provider === rules.set;
  if (!own && accounts.some(account => account.provider === provider)) {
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
