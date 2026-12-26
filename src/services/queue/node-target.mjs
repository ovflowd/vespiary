import { isVespiaryError } from '#core/errors.mjs';
import { fromJson } from '#store/columns.mjs';

import { schedulingMetadata } from './metadata.mjs';
import {
  resolveTarget,
  routing,
  savedTargets,
  targetChoices,
} from './model.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Job, QueueDeps } from '../types.d.ts' */

/** @typedef {{model?:string|null,effort?:Job['effort']}} Choice */

/**
 * The node a job was queued for. One that was only kept on its node later has
 * the choices of all nodes.
 * @param {Row} row - Job
 * @returns {string|null} The node, or null for any
 */
const queuedFor = row =>
  schedulingMetadata(row).keptOnNode === true
    ? null
    : (row.node_affinity ?? null);

/**
 * The model and effort of a job without those its node prefers. A choice that
 * equals the preference cannot be told from it.
 * @param {QueueDeps} deps - Settings and projects
 * @param {Row} row - Job
 * @returns {Promise<Choice>} What somebody chose
 */
export const chosenTarget = async (deps, row) => {
  const project = await deps.projects.get(String(row.project_id));
  const config = await routing(deps.settings);
  const { base } = savedTargets(row);
  const usual = targetChoices(config, project.providerOverrides, row.provider, {
    nodeAffinity: queuedFor(row),
  }).base;
  const level = base.effort ?? null;
  return {
    model: base.model === usual.model ? undefined : base.model,
    effort: level === usual.effort ? undefined : level,
  };
};

/**
 * What a waiting job runs with once it waits for another node: the model a
 * node prefers may exist only there.
 * @param {QueueDeps} deps - Settings, projects and nodes
 * @param {Row} row - Queued or parked job
 * @param {string|null} nodeId - Its next node, or null for any
 * @returns {Promise<{model:string|null,effort:string|null,node_targets:string|null}>} Columns to save
 * @throws {VespiaryError} `E_INVALID` when it cannot run there
 */
export const targetOn = async (deps, row, nodeId) => {
  const from = queuedFor(row);
  if (from === nodeId) {
    const { model, effort, node_targets: saved } = row;
    return { model, effort, node_targets: saved };
  }
  const { base, nodes } = savedTargets(row);
  /** @type {Choice} */
  let choice = nodes.find(node => node.nodeId === nodeId) ?? base;
  if (from !== null) {
    choice = await chosenTarget(deps, row);
  }
  const project = await deps.projects.get(String(row.project_id));
  const target = await resolveTarget(
    deps,
    project.providerOverrides,
    row.provider,
    {
      model: choice.model,
      effort: choice.effort,
      nodeAffinity: nodeId,
      labels: fromJson(row.labels, []),
      job: { kind: String(row.kind), mode: row.mode },
    }
  );
  return {
    model: target.model,
    effort: target.effort,
    node_targets: target.targets,
  };
};

/**
 * The same for a move nobody asked for, which must not fail the caller.
 * @param {QueueDeps} deps - Settings, projects and nodes
 * @param {Row} row - Queued job
 * @param {string|null} nodeId - Its next node, or null for any
 * @returns {Promise<Awaited<ReturnType<typeof targetOn>>|null>} Columns to save, or null when it cannot run there
 */
export const possibleTarget = async (deps, row, nodeId) => {
  try {
    const target = await targetOn(deps, row, nodeId);
    return target;
  } catch (error) {
    if (isVespiaryError(error) && error.code === 'E_INVALID') {
      return null;
    }
    throw error;
  }
};
