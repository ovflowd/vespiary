import { z } from 'zod';

import { PROVIDER_IDS } from '#config/constants.mjs';
import { effort, validEffort } from '#config/effort.mjs';
import { modelId } from '#config/fields.mjs';
import { conflict, invalid } from '#core/errors.mjs';

import { fromJson, parseInput, toJson } from '../utils.mjs';
import { schedulingMetadata } from './metadata.mjs';
import { jobSubject, lockJob, reload } from './rows.mjs';

/** @import { Actor, Job, QueueDeps } from '../types.d.ts' */

export const modelSchema = z.strictObject({
  provider: z.enum(PROVIDER_IDS),
  model: modelId.nullable().optional(),
  effort,
});

/**
 * Snapshot defaults so a later settings edit cannot change a queued job.
 * @param {QueueDeps} deps - Queue services
 * @param {Record<string, unknown>} overrides - Project overrides
 * @param {string} provider - Provider id
 * @param {{model?:string|null, effort?:string|null,nodeAffinity?:string|null}} input - Job fields
 * @returns {Promise<{model:string|null,effort:string|null,targets:string|null}>} Snapshot
 */
export const resolveTarget = async (deps, overrides, provider, input) => {
  const override = overrides[provider];
  const project =
    typeof override === 'string'
      ? { model: override }
      : /** @type {{model?:string|null,effort?:string|null}} */ (
          override ?? {}
        );
  const providers = await deps.settings.get('providers');
  const settings = providers[/** @type {keyof typeof providers} */ (provider)];
  const swarm = await deps.settings.get('swarm');
  const defaults = provider === swarm.provider ? swarm : null;
  const fallback =
    settings.preferredModels[0] ??
    defaults?.model ??
    ('model' in settings ? settings.model : null);
  const nodes =
    swarm.nodeModels?.filter(
      entry =>
        entry.provider === provider &&
        (!input.nodeAffinity || entry.nodeId === input.nodeAffinity)
    ) ?? [];
  /** Resolve each field independently.
   * @param {{model?:string|null,effort?:string|null}} [node] - Node preference
   * @returns {{model:string|null,effort:string|null}} Effective choice
   */
  const choose = (node = {}) => {
    const model =
      input.model === undefined
        ? (project.model ?? node.model ?? fallback)
        : input.model;
    const level =
      input.effort === undefined
        ? (project.effort ?? node.effort ?? defaults?.effort ?? null)
        : input.effort;
    if (!validEffort({ provider, model, effort: level })) {
      if (input.effort) {
        throw invalid(
          `Unsupported effort for ${provider}:${model ?? 'default'}`
        );
      }
      return { model, effort: null };
    }
    return { model, effort: level };
  };
  const base = choose(input.nodeAffinity ? nodes[0] : undefined);
  const targets = nodes.length
    ? toJson({
        base,
        nodes: nodes.map(entry => ({ nodeId: entry.nodeId, ...choose(entry) })),
      })
    : null;
  return { ...base, targets };
};

/**
 * Change the target under the same row lock as other queue controls.
 * @param {QueueDeps} deps - Queue services
 * @param {string} id - Job id
 * @param {z.input<typeof modelSchema>} input - Target
 * @param {Actor} actor - Who changed it
 * @returns {Promise<Job>} Updated job
 */
export const setModel = async (deps, id, input, actor) => {
  const data = parseInput(modelSchema, input, 'model');
  await deps.tx.run(async () => {
    const row = await lockJob(deps, id);
    if (row.state !== 'queued') {
      throw conflict('Only queued jobs can change model');
    }
    if (row.account_id && row.provider !== data.provider) {
      throw conflict('Job is pinned to an account');
    }
    const project = await deps.projects.get(String(row.project_id));
    const {
      model,
      effort: level,
      targets,
    } = await resolveTarget(deps, project.providerOverrides, data.provider, {
      ...data,
      model: data.model ?? undefined,
      nodeAffinity: row.node_affinity,
    });
    const metadata = schedulingMetadata(row);
    let available = row.available_at;
    if (row.provider !== data.provider) {
      if (metadata.usageLimitUntil === Number(available)) {
        available = null;
      }
      delete metadata.usageLimitUntil;
      delete metadata.usageLimitRequeues;
    }
    await deps.store.run(
      'UPDATE jobs SET provider = ?, model = ?, effort = ?, node_targets = ?, available_at = ?, metadata = ?, updated_at = ? WHERE id = ?',
      [
        data.provider,
        model,
        level,
        targets,
        available,
        toJson(metadata),
        deps.clock.now(),
        id,
      ]
    );
    await deps.tx.append('job.updated', jobSubject(row), {
      jobIds: [id],
      projectIds: [row.project_id],
      to: 'model',
      provider: data.provider,
      model,
      by: actor.by,
    });
  });
  return reload(deps, id);
};

/**
 * Apply the node snapshot before checking rejected or exhausted models.
 * @param {import('#store/types.d.ts').Row} candidate - Queued job
 * @param {string} nodeId - Leasing node
 */
export const selectNodeTarget = (candidate, nodeId) => {
  const targets = fromJson(candidate.node_targets, null);
  if (targets) {
    const match = targets.nodes.find(
      /** @param {{nodeId:string}} node - Preference */ node =>
        node.nodeId === nodeId
    );
    const { model, effort: level } = match ?? targets.base;
    Object.assign(candidate, { model, effort: level });
  }
};
