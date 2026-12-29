import { effort as level } from '#config/effort.mjs';
import { providerId } from '#config/fields.mjs';
import { roleProblem } from '#providers/roles.mjs';

import { nextNode } from '../queue/job-node.mjs';
import { fallbackTarget } from '../queue/model.mjs';
import { independentReviewer } from './convergence.mjs';

/** @import {z} from 'zod' */
/** @import { Round } from './prompts.mjs' */
/** @import {Context} from './autopilot.mjs' */

/** Changing accounts alone cannot resolve a model refusal.
 * @param {Context['refused']} refused - Failed reviewer, for a policy retry
 * @param {string} provider - Candidate provider
 * @param {string|null|undefined} model - Candidate model
 * @returns {boolean} Whether the candidate can handle the retry
 */
function differentModel(refused, provider, model) {
  if (!refused) {
    return true;
  }
  const previous =
    typeof refused.metadata.model === 'string'
      ? refused.metadata.model
      : refused.model;
  if (previous && model) {
    return previous !== model;
  }
  return refused.provider !== provider;
}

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
      !problem &&
      (!prior || independentReviewer(prior, { provider, model })) &&
      differentModel(refused, provider, model) &&
      !roleProblem(provider, {
        providers,
        model,
        role: 'review',
        jobMode: 'ro',
      })
    ) {
      return { provider, model, effort: level.parse(effort) };
    }
  }
  if (prior && !refused) {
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
