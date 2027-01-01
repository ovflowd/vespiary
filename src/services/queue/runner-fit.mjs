import { STALE_AFTER_MS } from '#cluster/constants.mjs';
import { fromJson, toJson } from '#store/columns.mjs';

import { OTHER_NODE_WAIT_MS } from '../constants.mjs';
import { list as listNodes, runsAgents } from '../nodes.mjs';
import { isFileProject } from '../projects.mjs';
import { hookReader, nodeHold, offerReader } from './node-holds.mjs';
import { hasSlots, matching } from './node-match.mjs';
import { supportsPinnedProvider } from './pin.mjs';

/** @import {Project,QueueDeps} from '../types.d.ts' */
/** @import { Row } from '#store/types.d.ts' */

/** @typedef {'now'|'later'|undefined} Fit Whether a node takes it, only after a wait, or none does */

/** The holds that end by themselves. Every other one waits for the owner. */
const USAGE_LIMIT = /limits?$/;

/**
 * Put a read-only job that is not queued yet through the scheduler's own
 * checks. While no node is registered, nothing is ruled out, as when the
 * queue parks a job.
 * @param {QueueDeps} deps - Queue services
 * @param {{project:Project,labels:string[],affinity:string|null,offered:boolean}} draft - The
 * job to be, and whether a usage limit rules a provider out too
 * @returns {Promise<(provider: string) => Promise<Fit>>} Whether a node can run
 * it on a provider
 */
export async function runnerFit(deps, { project, labels, affinity, offered }) {
  const registered = await listNodes(deps);
  if (!registered.length) {
    return async () => 'now';
  }
  const nodes = registered.filter(
    node =>
      runsAgents(node) &&
      hasSlots(node) &&
      !(node.role === 'satellite' && isFileProject(project))
  );
  const accounts = await deps.accounts.list();
  const policy = {
    offerOf: offerReader(deps),
    hookedOn: hookReader(deps),
    accounts,
    // A fallback would answer for another provider than the one asked about.
    fallbacks: [],
    now: deps.clock.now(),
  };
  return async provider => {
    const row = {
      project_id: project.id,
      mode: 'ro',
      provider,
      labels: toJson(labels),
      node_affinity: affinity,
      account_id: null,
      metadata: '{}',
    };
    /** @type {Fit} */
    let fit;
    for (const node of matching(nodes, row)) {
      // As lenient about an unreported platform as the lease is.
      const { platform, stats } = node;
      if (!supportsPinnedProvider(platform ?? '', stats.arch, provider)) {
        continue;
      }
      const hold = await nodeHold(deps, row, [node], policy);
      const up = policy.now - node.lastSeenAt <= STALE_AFTER_MS;
      if (!hold && up && !node.draining) {
        return 'now';
      }
      if (!hold || (!offered && USAGE_LIMIT.test(hold))) {
        fit = 'later';
      }
    }
    return fit;
  };
}

/**
 * A node that is offline, draining or at a usage limit is waited for only in
 * the job's first `OTHER_NODE_WAIT_MS` of being ready.
 *
 * @param {QueueDeps} deps - Queue services
 * @param {Project} project - Project of the job
 * @param {Row} row - Queued job
 * @param {string} provider - Candidate provider
 * @returns {Promise<'soon'|'later'|undefined>} Whether a node takes it now or
 * is still waited for, only one no longer waited for could, or none ever does
 */
export async function runsSomewhere(deps, project, row, provider) {
  const fit = await runnerFit(deps, {
    project,
    labels: fromJson(row.labels, []),
    affinity: row.node_affinity,
    offered: false,
  });
  const found = await fit(provider);
  const since = Number(row.available_at ?? row.created_at);
  const waited = deps.clock.now() - since >= OTHER_NODE_WAIT_MS;
  return found === 'now' || (found && !waited) ? 'soon' : found;
}
