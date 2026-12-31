import { effort as level } from '#config/effort.mjs';
import { providerId } from '#config/fields.mjs';
import { identity } from '#git/queue/model-identity.mjs';
import { runtimeSupported } from '#providers/local/detect.mjs';
import { LOCAL_RUNTIMES } from '#providers/local/runtimes.mjs';
import { roleProblem } from '#providers/roles.mjs';

import { LEASE_OFFERS } from '../constants.mjs';
import { getValue } from '../kv.mjs';
import { list as listNodes, runsAgents, runsProviderJobs } from '../nodes.mjs';
import { isFileProject } from '../projects.mjs';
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
/** @import {NodeInfo} from '../types.d.ts' */
/** @import {Context} from './autopilot.mjs' */
/** @import {Round} from './prompts.mjs' */

/**
 * Check static routing constraints without considering busy provider slots.
 * @param {NodeInfo} node - Eligible executor
 * @param {ReturnType<typeof providerId.parse>} provider - Review provider
 * @returns {boolean} Whether the node can run this provider
 */
function supportsReviewer(node, provider) {
  if (!runsProviderJobs(node.platform, provider)) {
    return false;
  }
  if (provider === 'ollama' || provider === 'mlx') {
    return runtimeSupported(LOCAL_RUNTIMES[provider], {
      platform: node.platform ?? '',
      arch: String(node.stats.arch ?? ''),
    });
  }
  return true;
}

/**
 * @param {Pick<Context, 'deps'|'project'|'work'>} ctx - Child job routing
 * @param {string|null} node - Child job affinity
 * @returns {Promise<NodeInfo[]>} Runners that meet the child's routing constraints
 */
async function eligibleNodes({ deps, project, work }, node) {
  const labels = jobLabels(work, project.labels);
  const nodes = await listNodes(deps);
  return nodes.filter(
    runner =>
      (!node || runner.id === node) &&
      runsAgents(runner) &&
      !runner.draining &&
      runner.capacity !== 0 &&
      !(runner.role === 'satellite' && isFileProject(project)) &&
      labels.every(label => runner.labels.includes(label))
  );
}

/**
 * @param {Context['deps']} deps - Services
 * @param {NodeInfo[]} nodes - Eligible executors
 * @param {boolean} offered - Skip what a runner last reported unavailable
 * @returns {Promise<(provider: ReturnType<typeof providerId.parse>) => boolean>}
 * Whether one of them can take a provider
 */
async function runnable(deps, nodes, offered) {
  /** @type {Map<string,Record<string,string>>} */
  const unavailable = new Map();
  if (offered) {
    for (const runner of nodes) {
      const offer = await getValue(deps, LEASE_OFFERS, runner.id);
      unavailable.set(runner.id, offer?.unavailable ?? {});
    }
  }
  return provider =>
    nodes.some(
      runner =>
        supportsReviewer(runner, provider) &&
        !unavailable.get(runner.id)?.[provider]
    );
}

/** A policy retry, a decline or a mere preference for a non-writer leaves
 * availability to lease routing and only checks a pin. An independent review
 * needs a provider that some runner supports, also after a decline.
 * @param {Pick<Context, 'deps'|'project'|'work'>} ctx - Child job routing
 * @param {string|null} node - Child job affinity
 * @param {{leased:boolean,offered:boolean}} options - Kind of selection
 * @returns {Promise<(provider: ReturnType<typeof providerId.parse>) => Promise<boolean>>}
 * Whether a provider fits the child
 */
async function providerFit(ctx, node, { leased, offered }) {
  const { deps, project, work } = ctx;
  if (leased) {
    const labels = [...work.labels, ...project.labels];
    return async provider => {
      if (!node) {
        return true;
      }
      const problem = await pinProblem(deps, node, provider, labels);
      return !problem;
    };
  }
  const eligible = await eligibleNodes(ctx, node);
  const runs = await runnable(deps, eligible, offered);
  return async provider => runs(provider);
}

/** Prefer independent configured targets without pinning an account or
 * overriding the normal lease-time availability checks.
 * @param {Context} ctx - Current work
 * @param {Round|undefined} prior - Original reviewer
 * @param {string|null} node - Child job affinity
 * @param {{offered?:boolean,choice?:{eligible:(model:string|undefined)=>boolean,first:string,preference:boolean},declined:Set<string|undefined>}} options - Skip providers that runners last reported unavailable, queue fix constraints, and providers that declined this commit
 * @returns {Promise<{ provider: ReturnType<typeof providerId.parse>, model?: string | null, effort?:
 * z.infer<typeof level> | null, accountId?: string | null } | undefined>} A reviewer
 * independent of the prior one, if configured. */
export async function reviewer(
  ctx,
  prior,
  node,
  { offered = false, choice, declined }
) {
  const { deps, project, work, refused, policy } = ctx;
  if (![prior, refused, choice, declined.size].some(Boolean)) {
    return;
  }
  const swarm = await deps.settings.get('swarm');
  const providers = await deps.settings.get('providers');
  const accounts = await deps.accounts.list();
  const candidates = reviewCandidateSpecs({ swarm, providers }, accounts);
  const specs = new Set([...(choice ? [choice.first] : []), ...candidates]);
  const fits = await providerFit({ deps, project, work }, node, {
    leased: [refused, choice?.preference, !prior && declined.size].some(
      Boolean
    ),
    offered,
  });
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
  for (const spec of specs) {
    const found = await usableTarget(deps, spec, rules);
    if (found) {
      // The configured reviewer keeps its effort.
      const own = spec === choice?.first;
      return own ? { ...found, effort: policy.reviewer?.effort } : found;
    }
  }
  if (prior && ![refused, choice, scopedOpinion(prior)].some(Boolean)) {
    return sameModel(deps, prior, rules);
  }
}

/** @typedef {{settings:Parameters<typeof fallbackTarget>[0],overrides:Parameters<typeof fallbackTarget>[1],accounts:{provider:string}[],node:string|null,fits:Awaited<ReturnType<typeof providerFit>>,prior:Round|undefined,excluded:ReturnType<typeof refusedTargets>|undefined,eligible:((model:string|undefined)=>boolean)|undefined,declined:Set<string|undefined>}} Selection */

/** @param {Context['deps']} deps - Services
 * @param {string} spec - Provider and optional model
 * @param {Selection} rules - What a reviewer has to satisfy
 * @returns {Promise<{ provider: ReturnType<typeof providerId.parse>, model: string | null, effort: z.infer<typeof level> | null } | undefined>} The target, if it may review */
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
  const compatible = await fits(provider);
  if (compatible) {
    return { provider, model, effort: level.parse(effort) };
  }
}

/** @param {((model:string|undefined)=>boolean)|undefined} eligible - Queue writer constraint
 * @param {string} provider - Candidate provider
 * @param {string|null} model - Candidate model
 * @returns {boolean} Whether the model wrote none of the work */
const writerFree = (eligible, provider, model) =>
  !eligible || eligible(identity(model ? `${provider}:${model}` : provider));

/** @param {Round|undefined} prior - Review with unresolved evidence
 * @returns {boolean} Whether a different model must give the opinion */
const scopedOpinion = prior =>
  Boolean(prior?.findings?.some(item => item.rule === 'inconclusive'));

/**
 * @param {Round|undefined} prior - Original reviewer for a dispute or triage
 * @param {ReturnType<typeof refusedTargets>|undefined} excluded - Refused targets
 * @param {Parameters<typeof roleProblem>[1]['providers']} providers - Provider settings
 * @param {{provider:string,model:string|null}} target - Candidate model
 * @returns {boolean} Whether the model is eligible to review
 */
const reviewModel = (prior, excluded, providers, { provider, model }) =>
  (!prior || independentReviewer(prior, { provider, model })) &&
  !(model && model === prior?.model && scopedOpinion(prior)) &&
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
