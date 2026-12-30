import { effort as level } from '#config/effort.mjs';
import { providerId } from '#config/fields.mjs';
import { isVespiaryError } from '#core/errors.mjs';

import { inRotation } from '../account-selection.mjs';
import { automaticSpecs } from '../queue/automatic.mjs';
import { nextNode } from '../queue/job-node.mjs';
import { fallbackTarget } from '../queue/model.mjs';
import { independentReviewer } from './convergence.mjs';

/** @import { Row } from '#store/types.d.ts' */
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
    mode: /** @type {const} */ ('ro'),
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
    if (problem || !independentReviewer(prior, { provider, model })) {
      continue;
    }
    const pinned =
      provider === (swarm.review.provider ?? swarm.provider)
        ? swarm.review.account
        : null;
    const ready = await reviewerReadiness(
      deps,
      project,
      {
        ...job,
        provider,
        account_id: pinned,
        accountFailover: swarm.review.accountFailover,
      },
      { model, effort: level.parse(effort) }
    );
    const choice = { provider, model, effort: level.parse(effort) };
    if (ready) {
      return choice;
    }
    if (ready === false) {
      waiting ??= choice;
    }
  }
  const account = await anotherAccount(deps, prior, job, project);
  return account?.ready ? account.target : (waiting ?? account?.target);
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
 * @param {Round} prior - Original reviewer
 * @param {Row & {mode:'ro',labels:string[]}} job - Node and role restrictions
 * @param {Context['project']} project - Review project
 * @returns {Promise<{target:{provider:ReturnType<typeof providerId.parse>,model:string|null,
 * accountId:string},ready:boolean}|undefined>} Another configured account and its readiness. */
async function anotherAccount(deps, prior, job, project) {
  if (!prior.provider || !prior.accountId) {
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
