import { z } from 'zod';

import { PROVIDER_IDS } from '#config/constants.mjs';
import { effort, validEffort } from '#config/effort.mjs';
import { modelId } from '#config/fields.mjs';
import { conflict, invalid } from '#core/errors.mjs';
import { MLX_PLATFORMS } from '#providers/local/constants.mjs';

import { runsAgents, runsProviderJobs } from '../nodes.mjs';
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
 * @param {Pick<import('#config/types.d.ts').Settings, 'providers'|'swarm'>} config - Routing defaults
 * @param {Record<string, unknown>} overrides - Project overrides
 * @param {string} provider - Provider id
 * @param {{model?:string|null, effort?:string|null,nodeAffinity?:string|null}} input - Job fields
 * @returns {{model:string|null,effort:string|null,targets:string|null,problem?:string}} Snapshot and any incompatible selection
 */
const candidateTarget = ({ providers, swarm }, overrides, provider, input) => {
  const override = overrides[provider];
  const project =
    typeof override === 'string'
      ? { model: override }
      : /** @type {{model?:string|null,effort?:string|null}} */ (
          override ?? {}
        );
  const settings = providers[/** @type {keyof typeof providers} */ (provider)];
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
  let problem;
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
      problem = `effort ${level} not supported by ${model ?? provider}`;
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
  return { ...base, targets, problem };
};

/**
 * Apply the effort stored under the complete fallback spec.
 * @param {Parameters<typeof candidateTarget>[0]} config - Routing defaults
 * @param {Record<string, unknown>} overrides - Project preferences
 * @param {string} spec - Provider or provider:model
 * @param {string|null} [nodeAffinity] - Pinned node
 */
export const fallbackTarget = (config, overrides, spec, nodeAffinity) => {
  const [provider, ...parts] = spec.split(':');
  const target = candidateTarget(config, overrides, provider, {
    model: parts.join(':').trim() || undefined,
    effort: config.swarm.fallbackEfforts?.[spec],
    nodeAffinity,
  });
  return { provider, ...target };
};

/**
 * Resolve provider-only fallbacks against the same defaults as a lease.
 * @param {Parameters<typeof candidateTarget>[0]} config - Routing defaults
 * @param {Record<string, unknown>} overrides - Project preferences
 * @param {string|null} [nodeAffinity] - Pinned node
 */
const validateFallbacks = (config, overrides, nodeAffinity) => {
  const { swarm } = config;
  for (const spec of swarm.fallbacks) {
    const target = fallbackTarget(config, overrides, spec, nodeAffinity);
    if (target.problem) {
      throw invalid(
        `Unsupported fallback effort for ${spec}: ${target.problem}`
      );
    }
  }
};

/**
 * Read the routing defaults once for all targets in a write.
 * @param {QueueDeps['settings']} settings - Current routing settings
 */
const routing = async settings => {
  const providers = await settings.get('providers');
  const swarm = await settings.get('swarm');
  return { providers, swarm };
};

/**
 * Reject incompatible base and node choices before persisting them.
 * @type {typeof candidateTarget}
 */
const checkedTarget = (config, overrides, provider, input) => {
  const target = candidateTarget(config, overrides, provider, input);
  if (target.problem) {
    throw invalid(`Unsupported effort for ${provider}: ${target.problem}`);
  }
  return target;
};

/**
 * Check every provider a job can select, including inherited efforts.
 * @param {Parameters<typeof candidateTarget>[0]} config - Proposed routing defaults
 * @param {Record<string, unknown>} overrides - Project preferences
 */
export const validateTargets = (config, overrides) => {
  for (const provider of PROVIDER_IDS) {
    checkedTarget(config, overrides, provider, {});
  }
  validateFallbacks(config, overrides);
};

/**
 * Check proposed project preferences against the current routing defaults.
 * @param {QueueDeps['settings']} settings - Current routing settings
 * @param {Record<string, unknown>} [overrides] - Proposed project preferences
 */
export const validateProjectTargets = async (settings, overrides) => {
  if (overrides) {
    const config = await routing(settings);
    validateTargets(config, overrides);
  }
};

/**
 * A pinned job must be leaseable on its node even after a provider change.
 * @param {QueueDeps} deps - Queue services
 * @param {string} nodeId - Pinned node
 * @param {string} provider - Requested provider
 */
const validatePin = async ({ store }, nodeId, provider) => {
  const node = await store.get(
    'SELECT platform, capabilities FROM nodes WHERE id = ?',
    [nodeId]
  );
  if (node && !runsAgents(node)) {
    throw invalid(`Node ${nodeId} cannot run agent jobs`);
  }
  const platform = node?.platform;
  if (!platform) {
    return;
  }
  if (
    !runsProviderJobs(platform, provider) ||
    (provider === 'mlx' &&
      !MLX_PLATFORMS.some(host => host.startsWith(`${platform}-`)))
  ) {
    throw invalid(`Node ${nodeId} (${platform}) cannot run ${provider} jobs`);
  }
};

/**
 * Reject invalid snapshots before saving a job.
 * @param {QueueDeps} deps - Queue services
 * @param {Record<string, unknown>} overrides - Project preferences
 * @param {string} provider - Provider id
 * @param {Parameters<typeof candidateTarget>[3]} input - Job fields
 */
export const resolveTarget = async (deps, overrides, provider, input) => {
  if (input.nodeAffinity) {
    await validatePin(deps, input.nodeAffinity, provider);
  }
  const config = await routing(deps.settings);
  const target = checkedTarget(config, overrides, provider, input);
  validateFallbacks(config, overrides, input.nodeAffinity);
  return target;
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

const snapshot = z.object({ model: modelId.nullable(), effort });
const nodeTargets = z.object({
  base: snapshot,
  nodes: z.array(snapshot.extend({ nodeId: z.string() })),
});

/**
 * Apply the node snapshot before checking rejected or exhausted models.
 * @param {import('#store/types.d.ts').Row} candidate - Queued job
 * @param {string} nodeId - Leasing node
 */
export const selectNodeTarget = (candidate, nodeId) => {
  if (!candidate.node_targets) {
    return;
  }
  const targets = parseInput(
    nodeTargets,
    fromJson(candidate.node_targets, null),
    'node targets'
  );
  const match = targets.nodes.find(node => node.nodeId === nodeId);
  const { model, effort: level } = match ?? targets.base;
  Object.assign(candidate, { model, effort: level });
};
