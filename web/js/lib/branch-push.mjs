import { status } from './status.mjs';

/**
 * Cluster workers publish Git branches so other nodes can fetch them.
 *
 * @param {string} kind - Project source kind
 * @param {string | undefined} [mode] - Node mode
 * @returns {boolean} Whether the cluster overrides the project setting
 */
export const clusterPush = (kind, mode = status.value?.node?.mode) =>
  kind === 'git' && (mode === 'member' || mode === 'satellite');

export const CLUSTER_PUSH_NOTE =
  'Cluster nodes always try to push Git job branches, even when pushing is off.';
