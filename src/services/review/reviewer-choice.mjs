import { effort as level } from '#config/effort.mjs';
import { providerId } from '#config/fields.mjs';
import { independentOfWriters } from '#git/queue/fix-lineage.mjs';
import { identity } from '#git/queue/model-identity.mjs';
import { roleProblem } from '#providers/roles.mjs';

import { get as getJob } from '../job-read.mjs';
import { accountTarget } from '../queue/account.mjs';
import { nextNode } from '../queue/job-node.mjs';
import { fallbackTarget } from '../queue/model.mjs';
import { independentReviewer } from './convergence.mjs';

/** @import {Context} from './autopilot.mjs' */
/** @import {Round} from './prompts.mjs' */
/** @import { z } from 'zod' */

/** Prefer a non-writer for queue fixes while preserving tie-break requirements.
 * @param {Context} ctx - Review series
 * @param {boolean} triage - Independent release triage
 * @returns {Promise<Context['policy']['reviewer'] | Awaited<ReturnType<typeof reviewer>> | null>} Null if a required independent review is unavailable */
export async function reviewChoice(ctx, triage) {
  const { data, work, deps, policy } = ctx;
  const prior = data.history.findLast(round => round.reviewedSha);
  const disputed = prior?.responses?.some(item => item.status === 'disputed');
  if (!triage && work.metadata.mergeFix) {
    const swarm = await deps.settings.get('swarm');
    const preferred = accountTarget(swarm, {
      kind: 'review',
      ...policy.reviewer,
    });
    if (!preferred.accountId) {
      const eligible = await independentOfWriters(
        getJob.bind(null, deps),
        work
      );
      const first = policy.reviewer?.model
        ? `${preferred.provider}:${policy.reviewer.model}`
        : preferred.provider;
      const independent = await reviewer(ctx, disputed ? prior : undefined, {
        eligible,
        first,
      });
      if (independent) {
        return { accountId: policy.reviewer?.accountId, ...independent };
      }
    }
  }
  if (triage || disputed) {
    const independent = await reviewer(ctx, prior);
    return independent ?? null;
  }
  return policy.reviewer;
}

/** @param {Round|undefined} prior - Disputed review
 * @param {ReturnType<typeof fallbackTarget>} target - Resolved choice
 * @param {(model:string|undefined)=>boolean} [eligible] - Queue writer constraint
 * @returns {boolean} Whether both independence requirements hold */
function independentTarget(prior, { model, provider }, eligible) {
  return (
    (!eligible ||
      eligible(identity(model ? `${provider}:${model}` : provider))) &&
    (!prior || independentReviewer(prior, { provider, model, accountId: null }))
  );
}

/** Prefer independent configured targets without pinning an account or
 * overriding the normal lease-time availability checks.
 * @param {Context} ctx - Current work
 * @param {Round|undefined} prior - Original reviewer
 * @param {{eligible:(model:string|undefined)=>boolean,first:string}} [choice] - Queue fix constraints
 * @returns {Promise<{ provider: ReturnType<typeof providerId.parse>, model?: string | null, effort?:
 * z.infer<typeof level> | null, accountId?: string | null } | undefined>} A reviewer
 * independent of the prior one, if configured. */
async function reviewer({ deps, project, root, work, policy }, prior, choice) {
  const { eligible, first } = choice ?? {};
  if (!prior && !eligible) {
    return;
  }
  const swarm = await deps.settings.get('swarm');
  const providers = await deps.settings.get('providers');
  const accounts = await deps.accounts.list();
  const specs = new Set([
    ...(first ? [first] : []),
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
      problem ||
      !independentTarget(prior, target, eligible) ||
      roleProblem(provider, { providers, model, role: 'review', jobMode: 'ro' })
    ) {
      continue;
    }
    const selected =
      spec === first ? policy.reviewer?.effort : level.parse(effort);
    return { provider, model, effort: selected };
  }
  return prior && !eligible ? anotherAccount(deps, prior) : undefined;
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
