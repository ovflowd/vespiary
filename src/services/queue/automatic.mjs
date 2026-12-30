import { satelliteReadiness } from '#cluster/lease-terms.mjs';
import { PROVIDER_IDS } from '#config/constants.mjs';
import { fromJson } from '#store/columns.mjs';

import { LEASE_OFFERS } from '../constants.mjs';
import { getValue } from '../kv.mjs';
import { list, runsProviderJobs } from '../nodes.mjs';
import { independentReviewer, reviewStage } from '../review/convergence.mjs';
import { KEEPER } from '../review/followup-rules.mjs';
import { reviewPolicy } from '../review/policy.mjs';
import { liveNodes } from './lease/room.mjs';
import { providerPinned, schedulingMetadata } from './metadata.mjs';

/** @import { LeaseOffer } from './node-holds.mjs' */
/** @import { Row } from '#store/types.d.ts' */
/** @import { QueueDeps, ServiceDeps, Project } from '../types.d.ts' */
/** @import { Series } from '../review/autopilot.mjs' */
/** @import { Settings } from '#config/types.d.ts' */

/** Keep the configured order, including alternative models of one provider.
 * @param {ServiceDeps & Pick<QueueDeps,'accounts'>} deps - Account directory
 * @param {Pick<Settings,'providers'|'swarm'>} config - Routing defaults
 * @param {string|null} [nodeId] - Polling worker, null for configured targets only, or omitted for the live fleet
 * @returns {Promise<string[]>} Configured targets */
export async function automaticSpecs(deps, { swarm, providers }, nodeId) {
  const accounts = await deps.accounts.list();
  // Keep the order of explicitly configured targets and known accounts.
  const offered = new Set();
  const available = new Set();
  /** @type {Awaited<ReturnType<typeof list>>} */
  let nodes = [];
  if (nodeId === undefined) {
    nodes = await list(deps);
  }
  const workers = nodeId
    ? [{ id: nodeId, platform: undefined }]
    : liveNodes(nodes, deps.clock.now(), swarm.maxConcurrentJobs).filter(
        node => !node.draining
      );
  for (const { id, platform } of workers) {
    /** @type {LeaseOffer|undefined} */
    const offer = await getValue(deps, LEASE_OFFERS, id);
    if (!offer) {
      continue;
    }
    const { satelliteReady } = satelliteReadiness(offer.pendingTerms);
    for (const provider of PROVIDER_IDS) {
      if (
        offer.unavailable[provider] ||
        !runsProviderJobs(platform, provider)
      ) {
        continue;
      }
      if (
        offer.pendingTerms?.some(key => key.startsWith(`ready:${provider}:`))
      ) {
        offered.add(provider);
      }
      if (
        offer.reportsAvailability &&
        // A poll checks terms after routing so it can report the hold.
        (nodeId || satelliteReady?.(provider, null) !== false)
      ) {
        available.add(provider);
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
      ...available,
    ]),
  ];
  return specs;
}

/** Recover independence from the series, including jobs queued before upgrade.
 * @param {QueueDeps} deps - Queue services
 * @param {Row} row - Waiting job
 * @returns {Promise<((target:{provider:string,model:string|null})=>boolean)|undefined>} Filter when independence is required */
export async function independentTarget({ store }, row) {
  const triage = row.created_by === 'review-triage';
  if (
    !triage &&
    (row.created_by !== 'review-autopilot' || row.kind !== 'review')
  ) {
    return;
  }
  const root = await store.get('SELECT review_data FROM jobs WHERE id=?', [
    row.review_root ?? row.parent_id,
  ]);
  const data = /** @type {Series} */ (fromJson(root?.review_data, {}) ?? {});
  const prior = data.history?.findLast(round => round.reviewedSha);
  if (!triage && reviewStage(data) !== 'tie-break') {
    return;
  }
  return target => Boolean(prior && independentReviewer(prior, target));
}

/** Older jobs did not record whether the provider was supplied. Only infer
 * automation for jobs owned by the review loop.
 * @param {Row} row - Job
 * @param {Project} project - Current project
 * @param {Settings['swarm']} swarm - Current defaults
 * @param {boolean} independent - The review series requires an independent target
 * @returns {boolean} Whether the scheduler may look beyond normal fallbacks */
export function automatic(row, project, swarm, independent) {
  const meta = schedulingMetadata(row);
  if (providerPinned(row, meta)) {
    return false;
  }
  if (typeof row.automatic_provider === 'number') {
    return row.automatic_provider === 1;
  }
  if (
    independent ||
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
