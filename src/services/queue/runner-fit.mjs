import { STALE_AFTER_MS } from '#cluster/constants.mjs';
import { runtimeSupported } from '#providers/local/detect.mjs';
import { LOCAL_RUNTIMES } from '#providers/local/runtimes.mjs';
import { toJson } from '#store/columns.mjs';

import { list as listNodes, runsAgents } from '../nodes.mjs';
import { isFileProject } from '../projects.mjs';
import { hookReader, nodeHold, offerReader } from './node-holds.mjs';
import { hasSlots, matching } from './node-match.mjs';

/** @import {NodeInfo,Project,QueueDeps} from '../types.d.ts' */

/** @typedef {'now'|'later'|undefined} Fit Whether a node takes it, only after a wait, or none does */

/** The holds that end by themselves. Every other one waits for the owner. */
const USAGE_LIMIT = /limits?$/;

/**
 * @param {NodeInfo} node - Executor
 * @param {string} provider - Candidate provider
 * @returns {boolean} Whether a local model's runtime runs there
 */
const runtimeRuns = (node, provider) =>
  (provider !== 'ollama' && provider !== 'mlx') ||
  runtimeSupported(LOCAL_RUNTIMES[provider], {
    platform: node.platform ?? '',
    arch: String(node.stats.arch ?? ''),
  });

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
      if (!runtimeRuns(node, provider)) {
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
