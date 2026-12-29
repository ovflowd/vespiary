import { effort as level } from '#config/effort.mjs';
import { providerId } from '#config/fields.mjs';
import { runtimeSupported } from '#providers/local/detect.mjs';
import { LOCAL_RUNTIMES } from '#providers/local/runtimes.mjs';
import { roleProblem } from '#providers/roles.mjs';

import { list as listNodes, runsAgents, runsProviderJobs } from '../nodes.mjs';
import { isFileProject } from '../projects.mjs';
import { jobLabels } from '../queue/metadata.mjs';
import { fallbackTarget } from '../queue/model.mjs';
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

/** Prefer independent configured targets without pinning an account or
 * overriding the normal lease-time availability checks.
 * @param {Context} ctx - Current work
 * @param {Round|undefined} prior - Original reviewer
 * @param {string|null} node - Child job affinity
 * @returns {Promise<{ provider: ReturnType<typeof providerId.parse>, model?: string | null, effort?:
 * z.infer<typeof level> | null, accountId?: string } | undefined>} A reviewer
 * independent of the prior one, if configured. */
export async function reviewer({ deps, project, work }, prior, node) {
  if (!prior) {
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
  const eligible = await eligibleNodes({ deps, project, work }, node);
  for (const spec of specs) {
    const target = fallbackTarget(
      { swarm, providers },
      project.providerOverrides,
      spec,
      node
    );
    const provider = providerId.parse(target.provider);
    if (!eligible.some(runner => supportsReviewer(runner, provider))) {
      continue;
    }
    if (accounts.some(account => account.provider === provider)) {
      const available = await deps.accounts.candidates(provider);
      if (!available.length) {
        continue;
      }
    }
    const { model, effort, problem } = target;
    if (
      !problem &&
      independentReviewer(prior, { provider, model, accountId: null }) &&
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
  const previousProvider = providerId.safeParse(prior.provider);
  if (
    previousProvider.success &&
    providers[previousProvider.data].enabled &&
    eligible.some(runner => supportsReviewer(runner, previousProvider.data))
  ) {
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
