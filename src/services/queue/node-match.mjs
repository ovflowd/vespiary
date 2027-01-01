/**
 * Which nodes could ever take a job, by what their heartbeats say.
 */

import { fromJson } from '#store/columns.mjs';

import { dashboardJobs, runsAgents, runsProviderJobs } from '../nodes.mjs';
import { signsHere } from './signed-candidate.mjs';

/** @import { NodeInfo } from '../types.d.ts' */
/** @import { Row } from '#store/types.d.ts' */

/**
 * @param {NodeInfo[]} nodes - Executors
 * @param {Row} row - Queued job
 * @returns {NodeInfo[]} Those its node, platform and labels allow
 */
export const matching = (nodes, row) => {
  const labels = /** @type {string[]} */ (fromJson(row.labels, []));
  return nodes.filter(
    node =>
      (!row.node_affinity || node.id === row.node_affinity) &&
      runsProviderJobs(node.platform, row.provider) &&
      labels.every(label => node.labels.includes(label))
  );
};

/** @param {NodeInfo} node - Executor
 * @returns {boolean} Whether it has any job slot */
export const hasSlots = node => (dashboardJobs(node) ?? node.capacity) !== 0;

/** A node without slots still takes the candidate that only it may sign.
 * @param {NodeInfo} node - Matching node
 * @param {Row} row - Queued job
 * @returns {boolean} Whether it can ever lease the job */
export const hasSlotFor = (node, row) =>
  hasSlots(node) ||
  (node.id === row.node_affinity &&
    row.created_by === 'merge-queue' &&
    row.mode === 'rw' &&
    signsHere(row));

/**
 * @param {Row} row - Queued job that no live node can take
 * @param {NodeInfo[]} able - Live nodes that match it, all without slots
 * @param {{nodes:NodeInfo[],live:NodeInfo[]}} fleet - All heartbeats, and the
 * executors among them that still report
 * @returns {{reason:string,node?:NodeInfo}|null} What it waits for, if that can
 * be said
 */
export function unmatched(row, [first], { nodes, live }) {
  if (first) {
    return row.node_affinity
      ? { reason: `${first.name} has no job slots`, node: first }
      : { reason: 'no online node with job slots can run it' };
  }
  const node = nodes.find(item => item.id === row.node_affinity);
  if (row.node_affinity && !node) {
    return {
      reason: `waiting for pinned node ${row.node_affinity} to register`,
    };
  }
  if (!node || live.includes(node)) {
    return null;
  }
  const state = runsAgents(node) ? 'is offline' : 'runs no jobs';
  return { reason: `${node.name} ${state}`, node };
}
