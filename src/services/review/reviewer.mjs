import { effort as level } from '#config/effort.mjs';
import { providerId } from '#config/fields.mjs';
import { roleProblem } from '#providers/roles.mjs';

import { inRotation } from '../account-selection.mjs';
import { automaticSpecs } from '../queue/automatic.mjs';
import { nextNode } from '../queue/job-node.mjs';
import { fallbackTarget } from '../queue/model.mjs';
import { independentReviewer } from './convergence.mjs';

/** @import { Settings } from '#config/types.d.ts' */
/** @import { Round } from './prompts.mjs' */
/** @import { z } from 'zod' */
/** @import { Context } from './autopilot.mjs' */

/** Prefer independent configured targets without pinning an account or
 * overriding the normal lease-time availability checks.
 * @param {Context} ctx - Current work
 * @param {Round|undefined} prior - Original reviewer
 * @returns {Promise<{ provider: ReturnType<typeof providerId.parse>, model?: string | null, effort?:
 * z.infer<typeof level> | null, accountId?: string } | undefined>} A reviewer
 * independent of the prior one, if configured. */
export async function reviewer({ deps, project, root, work }, prior) {
  if (!prior) {
    return;
  }
  const swarm = await deps.settings.get('swarm');
  const providers = await deps.settings.get('providers');
  const specs = await automaticSpecs(deps, { swarm, providers });
  const node = await nextNode(deps, root, work);
  const job = {
    project_id: project.id,
    node_affinity: node,
    labels: [...new Set([...project.labels, ...work.labels])],
    kind: 'review',
    mode: 'ro',
  };
  /** @type {Awaited<ReturnType<typeof reviewer>>} */
  let waiting;
  for (const spec of specs) {
    const target = fallbackTarget(
      { swarm, providers },
      project.providerOverrides,
      spec,
      node
    );
    const provider = providerId.parse(target.provider);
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
      const pinned =
        provider === (swarm.review.provider ?? swarm.provider)
          ? swarm.review.account
          : null;
      const ready = await deps.queue.canRun({
        ...job,
        provider,
        model,
        account_id: pinned,
        accountFailover: swarm.review.accountFailover,
      });
      const choice = { provider, model, effort: level.parse(effort) };
      if (ready) {
        return choice;
      }
      waiting ??= choice;
    }
  }
  const account = await anotherAccount(deps, prior, job, providers);
  return account?.ready ? account.target : (waiting ?? account?.target);
}

/** @param {Context['deps']} deps - Services
 * @param {Round} prior - Original reviewer
 * @param {Record<string,unknown>} job - Node and role restrictions
 * @param {Settings['providers']} providers - Configured provider roles
 * @returns {Promise<{target:{provider:ReturnType<typeof providerId.parse>,model:string|null,
 * accountId:string},ready:boolean}|undefined>} Another configured account and its readiness. */
async function anotherAccount(deps, prior, job, providers) {
  if (!prior.provider || !prior.accountId) {
    return;
  }
  const provider = providerId.parse(prior.provider);
  const model = prior.model ?? null;
  if (
    roleProblem(provider, { providers, model, role: 'review', jobMode: 'ro' })
  ) {
    return;
  }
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
    const ready = await deps.queue.canRun({
      ...job,
      ...target,
      account_id: account.id,
    });
    if (ready) {
      return { target, ready };
    }
    waiting ??= { target, ready };
  }
  return waiting;
}
