import { effort as level } from '#config/effort.mjs';
import { providerId } from '#config/fields.mjs';
import { roleProblem } from '#providers/roles.mjs';

import { nextNode } from '../queue/job-node.mjs';
import { fallbackTarget } from '../queue/model.mjs';
import { pinProblem } from '../queue/pin.mjs';
import { refusedTarget, refusedTargets } from '../queue/refusal-targets.mjs';
import { independentReviewer } from './convergence.mjs';

/** @import {z} from 'zod' */
/** @import { Round } from './prompts.mjs' */
/** @import {Context} from './autopilot.mjs' */

/** Prefer independent configured targets without pinning an account or
 * overriding the normal lease-time availability checks.
 * @param {Context} ctx - Current work
 * @param {Round|undefined} prior - Original reviewer
 * @returns {Promise<{ provider: ReturnType<typeof providerId.parse>, model?: string | null, effort?:
 * z.infer<typeof level> | null, accountId?: string } | undefined>} A reviewer
 * independent of the prior one, if configured. */
export async function reviewer({ deps, project, root, work, refused }, prior) {
  if (!prior && !refused) {
    return;
  }
  const swarm = await deps.settings.get('swarm');
  const providers = await deps.settings.get('providers');
  const accounts = await deps.accounts.list();
  const specs = new Set([
    ...swarm.fallbacks,
    ...accounts
      .filter(account => account.enabled)
      .map(account => account.provider),
    swarm.provider,
    ...Object.entries(providers).flatMap(([name, p]) =>
      p.preferredModels.map(model => `${name}:${model}`)
    ),
  ]);
  const node = await nextNode(deps, root, work);
  const excluded = refused && refusedTargets(refused);
  const labels = [...work.labels, ...project.labels];
  for (const spec of specs) {
    const target = fallbackTarget(
      { swarm, providers },
      project.providerOverrides,
      spec,
      node
    );
    const provider = providerId.parse(target.provider);
    if (accounts.some(account => account.provider === provider)) {
      const available = await deps.accounts.candidates(provider);
      if (!available.length) {
        continue;
      }
    }
    const { model, effort, problem } = target;
    if (
      problem ||
      !reviewModel(prior, excluded, providers, { provider, model })
    ) {
      continue;
    }
    const compatible = await fitsNode(deps, node, provider, labels);
    if (compatible) {
      return { provider, model, effort: level.parse(effort) };
    }
  }
  if (prior && !refused) {
    const target = await anotherAccount(deps, prior);
    if (target) {
      const compatible = await fitsNode(deps, node, target.provider, labels);
      return compatible ? target : undefined;
    }
  }
}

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

/** @param {Context['deps']} deps - Services
 * @param {string|null} node - Node holding the work, if pinned
 * @param {string} provider - Candidate provider
 * @param {string[]} labels - Required job labels
 * @returns {Promise<boolean>} Whether this node can run the target
 */
async function fitsNode(deps, node, provider, labels) {
  if (!node) {
    return true;
  }
  const problem = await pinProblem(deps, node, provider, labels);
  return !problem;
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
