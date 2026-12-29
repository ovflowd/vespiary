import { satelliteReadiness } from '#cluster/lease-terms.mjs';
import { PROVIDER_IDS } from '#config/constants.mjs';
import { fromJson } from '#store/columns.mjs';

import { LEASE_OFFERS } from '../constants.mjs';
import { getValue } from '../kv.mjs';
import { list } from '../nodes.mjs';
import { independentReviewer } from '../review/convergence.mjs';
import { KEEPER } from '../review/followup-rules.mjs';
import { reviewPolicy } from '../review/policy.mjs';
import { providerPinned, schedulingMetadata } from './metadata.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { QueueDeps, ServiceDeps, Project } from '../types.d.ts' */
/** @import { Series } from '../review/autopilot.mjs' */
/** @import { Settings } from '#config/types.d.ts' */

/** Keep the configured order, including alternative models of one provider.
 * @param {ServiceDeps & Pick<QueueDeps,'accounts'>} deps - Account directory
 * @param {Pick<Settings,'providers'|'swarm'>} config - Routing defaults
 * @param {string} [nodeId] - Worker asking for this job
 * @returns {Promise<string[]>} Configured targets */
export async function automaticSpecs(deps, { swarm, providers }, nodeId) {
  const accounts = await deps.accounts.list();
  // A satellite keeps its own accounts. Only the provider names are needed.
  const offered = new Set();
  let ids;
  /** @type {ReturnType<typeof satelliteReadiness>['satelliteReady']} */
  let ready;
  if (nodeId) {
    ids = [nodeId];
  } else {
    const nodes = await list(deps);
    ids = nodes
      .filter(
        node =>
          node.role === 'satellite' && !node.draining && node.capacity !== 0
      )
      .map(node => node.id);
  }
  for (const id of ids) {
    const offer = await getValue(deps, LEASE_OFFERS, id);
    if (nodeId) {
      ready = satelliteReadiness(offer?.pendingTerms).satelliteReady;
    }
    for (const key of offer?.pendingTerms ?? []) {
      const [state, provider] = key.split(':');
      if (
        state === 'ready' &&
        PROVIDER_IDS.includes(provider) &&
        !offer.unavailable[provider]
      ) {
        offered.add(provider);
      }
    }
  }
  const specs = [
    ...new Set([
      ...swarm.fallbacks,
      ...accounts
        .filter(account => account.enabled)
        .map(account => account.provider),
      ...offered,
      swarm.provider,
      ...Object.entries(providers).flatMap(([name, p]) =>
        p.preferredModels.map(model => `${name}:${model}`)
      ),
    ]),
  ];
  // A held first fallback must not hide a later runnable one.
  return specs.filter(spec => ready?.(spec.split(':')[0], null) !== false);
}

/** Recover independence from the series, including jobs queued before upgrade.
 * @param {QueueDeps} deps - Queue services
 * @param {Row} row - Waiting job
 * @returns {Promise<(target:{provider:string,model:string|null})=>boolean>} Filter for replacements */
export async function independentTarget({ store }, row) {
  const triage = row.created_by === 'review-triage';
  if (
    !triage &&
    (row.created_by !== 'review-autopilot' || row.kind !== 'review')
  ) {
    return () => true;
  }
  const root = await store.get('SELECT review_data FROM jobs WHERE id=?', [
    row.review_root ?? row.parent_id,
  ]);
  const data = /** @type {Series} */ (fromJson(root?.review_data, {}) ?? {});
  const prior = data.history?.findLast(round => round.reviewedSha);
  if (!triage && !prior?.responses?.some(item => item.status === 'disputed')) {
    return () => true;
  }
  return target => Boolean(prior && independentReviewer(prior, target));
}

/** Older jobs did not record whether the provider was supplied. Only infer
 * automation for jobs owned by the review loop.
 * @param {Row} row - Job
 * @param {Project} project - Current project
 * @param {Settings['swarm']} swarm - Current defaults
 * @returns {boolean} Whether the scheduler may look beyond normal fallbacks */
export function automatic(row, project, swarm) {
  const meta = schedulingMetadata(row);
  if (providerPinned(row, meta) || meta.automaticProvider === false) {
    return false;
  }
  if (
    meta.automaticProvider === true ||
    row.created_by === 'review-triage' ||
    (row.created_by === KEEPER && meta.followups)
  ) {
    return true;
  }
  if (row.created_by !== 'review-autopilot') {
    return false;
  }
  const policy = reviewPolicy.parse(project.providerOverrides.review ?? {});
  return row.kind === 'review'
    ? !policy.reviewer && !swarm.review.provider
    : !policy.fix;
}
