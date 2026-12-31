import { z } from 'zod';

import { PROVIDER_IDS } from '#config/constants.mjs';
import { effort, validEffort } from '#config/effort.mjs';
import { modelId } from '#config/fields.mjs';
import { providerEffort } from '#config/provider-default.mjs';
import { conflict, invalid } from '#core/errors.mjs';
import { parseInput } from '#core/validation.mjs';
import { jobRoleQuery, roleProblem } from '#providers/roles.mjs';
import { fromJson, toJson } from '#store/columns.mjs';

import { accountFields, changeAccount } from './account.mjs';
import {
  resetProviderWait,
  accountEdit,
  schedulingMetadata,
} from './metadata.mjs';
import { validatePin } from './pin.mjs';
import { jobSubject, lockJob, reload } from './rows.mjs';

/** @import { Settings } from '#config/types.d.ts' */
/** @import { Row } from '#store/types.d.ts' */
/** @import { Actor, Job, QueueDeps } from '../types.d.ts' */
/** @import { output } from 'zod' */

export const modelSchema = z.strictObject({
  ...accountFields,
  provider: z.enum(PROVIDER_IDS),
  model: modelId.nullable().optional(),
  effort,
});
export const modelPatchSchema = modelSchema.partial();

const snapshot = z.object({ model: modelId.nullable(), effort });
const nodeTargets = z.object({
  base: snapshot,
  nodes: z.array(snapshot.extend({ nodeId: z.string() })),
});

/**
 * A null model in a partial edit resets it to the routing default.
 * @param {string|null|undefined} model - Patch field
 * @param {z.output<typeof snapshot>|undefined} previous - Saved target
 * @param {string|null} fallback - Routing default
 * @returns {string | null} The model to save
 */
function editedModel(model, previous, fallback) {
  if (model === undefined) {
    return previous ? previous.model : fallback;
  }
  return previous && model === null ? fallback : model;
}

/**
 * On reset, new nodes previously used the saved base effort.
 * @param {{nodeId:string,model?:string|null,effort?:string|null}[]} nodes - Current matching defaults
 * @param {{saved?:z.output<typeof nodeTargets>,model?:string|null}} input - Edit
 * @param {(node?:{model?:string|null,effort?:string|null},previous?:z.output<typeof snapshot>)=>{model:string|null,effort:string|null}} choose - Resolve one target
 * @returns {{ nodeId: string, model: string | null, effort: string | null }[]}
 * A target for each node
 */
function selectNodes(nodes, { saved, model }, choose) {
  const selected = (saved?.nodes ?? []).map(entry => ({
    nodeId: entry.nodeId,
    ...choose(
      nodes.find(node => node.nodeId === entry.nodeId),
      entry
    ),
  }));
  if (!saved || model === null) {
    for (const node of nodes) {
      if (!selected.some(entry => entry.nodeId === node.nodeId)) {
        selected.push({ nodeId: node.nodeId, ...choose(node, saved?.base) });
      }
    }
  }
  return selected;
}

/**
 * Resolve the base and node choices before validating the effort.
 * @param {Pick<Settings, 'providers'|'swarm'>} config - Routing defaults
 * @param {Record<string, unknown>} overrides - Project overrides
 * @param {string} provider - Provider id
 * @param {{model?:string|null, effort?:string|null,nodeAffinity?:string|null,saved?:z.output<typeof nodeTargets>,job?:{kind:string,mode:"rw"|"ro"}}} input - Job fields
 * @returns {{ base: { model: string | null, effort: string | null }, nodes: {
 * nodeId: string, model: string | null, effort: string | null }[] }} The base
 * and node targets
 */
export const targetChoices = (
  { providers, swarm },
  overrides,
  provider,
  input
) => {
  const { saved } = input;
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
  /** Resolve each field independently.
   * @param {{model?:string|null,effort?:string|null}} [node] - Node preference
   * @param {z.output<typeof snapshot>} [previous] - Saved target
   * @returns {{model:string|null,effort:string|null}} Effective choice
   */
  const choose = (node = {}, previous) => {
    const defaultModel = project.model ?? node.model ?? fallback;
    const model = editedModel(input.model, previous, defaultModel);
    // A set level that a job's own model lacks is passed over, not refused.
    const own = Boolean(input.job && input.model);
    const defaultEffort = previous
      ? (previous.effort ?? null)
      : ([
          project.effort,
          node.effort,
          defaults?.effort,
          providerEffort(providers, provider, model),
        ].find(
          item =>
            item && (!own || validEffort({ provider, model, effort: item }))
        ) ?? null);
    const { effort: level = defaultEffort } = input;
    return { model, effort: level };
  };
  return {
    base: choose(input.nodeAffinity ? nodes[0] : undefined, saved?.base),
    nodes: selectNodes(nodes, input, choose),
  };
};

/**
 * Snapshot defaults so a later settings edit cannot change a queued job.
 * @param {Parameters<typeof targetChoices>[0]} config - Routing defaults
 * @param {Record<string, unknown>} overrides - Project preferences
 * @param {string} provider - Provider id
 * @param {Parameters<typeof targetChoices>[3]} input - Job fields
 * @returns {{ targets: string | null, problem: string | undefined, model:
 * string | null, effort: string | null }} The base target and the snapshot to
 * save
 */
const candidateTarget = (config, overrides, provider, input) => {
  const { base, nodes } = targetChoices(config, overrides, provider, input);
  let problem;
  for (const choice of [base, ...nodes]) {
    if (!validEffort({ provider, ...choice })) {
      problem = `effort ${choice.effort} not supported by ${choice.model ?? provider}`;
      choice.effort = null;
    } else if (input.job) {
      const reason = roleProblem(
        provider,
        {
          providers: config.providers,
          model: choice.model,
          ...jobRoleQuery(input.job.kind, input.job.mode),
        },
        null,
        choice === base && !choice.model && nodes.length > 0
      );
      if (reason) {
        throw invalid(reason, [{ path: ['model'], message: reason }]);
      }
    }
  }
  return {
    ...base,
    targets: nodes.length ? toJson({ base, nodes }) : null,
    problem,
  };
};

/**
 * Extract the explicit overrides from a fallback spec.
 * @param {Parameters<typeof targetChoices>[0]} config - Routing defaults
 * @param {string} spec - Provider or provider:model
 * @returns {{ provider: string, model: string | undefined, effort:
 * NonNullable<Parameters<typeof
 * targetChoices>[0]['swarm']['fallbackEfforts']>[string] | undefined }} The
 * provider, model and effort
 */
const fallbackInput = (config, spec) => {
  const [provider, ...parts] = spec.split(':');
  return {
    provider,
    model: parts.join(':').trim() || undefined,
    effort: config.swarm.fallbackEfforts?.[spec],
  };
};

/**
 * Apply the effort stored under the complete fallback spec.
 * @param {Parameters<typeof candidateTarget>[0]} config - Routing defaults
 * @param {Record<string, unknown>} overrides - Project preferences
 * @param {string} spec - Provider or provider:model
 * @param {string|null} [nodeAffinity] - Pinned node
 * @returns {ReturnType<typeof candidateTarget> & { provider: string }} The
 * target with its provider
 */
export const fallbackTarget = (config, overrides, spec, nodeAffinity) => {
  const { provider, ...input } = fallbackInput(config, spec);
  const target = candidateTarget(config, overrides, provider, {
    ...input,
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
 * @returns {Promise<{ providers: Settings['providers'], swarm:
 * Settings['swarm'] }>} The provider and swarm settings
 */
export const routing = async settings => {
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
 * Check only changed effective model and effort pairs, so a saved
 * incompatibility cannot prevent unrelated edits or repairs elsewhere.
 * @param {string} provider - Provider id
 * @param {string} where - Error prefix
 * @param {ReturnType<typeof targetChoices>} after - Proposed choices
 * @param {ReturnType<typeof targetChoices>} [before] - Current choices
 */
const validateChoices = (provider, where, after, before) => {
  const previous = Map.groupBy(before?.nodes ?? [], node => node.nodeId);
  for (const choice of [{ ...after.base, nodeId: null }, ...after.nodes]) {
    const old = choice.nodeId
      ? previous.get(choice.nodeId)?.shift()
      : before?.base;
    if (choice.model === old?.model && choice.effort === old?.effort) {
      continue;
    }
    if (!validEffort({ provider, ...choice })) {
      throw invalid(
        `${where}: effort ${choice.effort} not supported by ${choice.model ?? provider}`
      );
    }
  }
};

/**
 * Check every changed job target, including provider-only fallbacks.
 * @param {Parameters<typeof candidateTarget>[0]} config - Proposed routing defaults
 * @param {Record<string, unknown>} overrides - Proposed project preferences
 * @param {Parameters<typeof candidateTarget>[0]} previous - Current routing defaults
 * @param {Record<string, unknown>} [previousOverrides] - Current project preferences
 */
export const validateTargets = (
  config,
  overrides,
  previous,
  previousOverrides = overrides
) => {
  for (const provider of PROVIDER_IDS) {
    const after = targetChoices(config, overrides, provider, {});
    const before = targetChoices(previous, previousOverrides, provider, {});
    validateChoices(
      provider,
      `Unsupported effort for ${provider}`,
      after,
      before
    );
  }
  const oldFallbacks = new Set(previous.swarm.fallbacks);
  for (const spec of new Set(config.swarm.fallbacks)) {
    const { provider, ...input } = fallbackInput(config, spec);
    const after = targetChoices(config, overrides, provider, input);
    const before = oldFallbacks.has(spec)
      ? targetChoices(
          previous,
          previousOverrides,
          provider,
          fallbackInput(previous, spec)
        )
      : undefined;
    validateChoices(
      provider,
      `Unsupported fallback effort for ${spec}`,
      after,
      before
    );
  }
};

/**
 * Check proposed project preferences against the current routing defaults.
 * @param {QueueDeps['settings']} settings - Current routing settings
 * @param {Record<string, unknown>} current - Current project preferences
 * @param {Record<string, unknown>} [overrides] - Proposed project preferences
 */
export const validateProjectTargets = async (settings, current, overrides) => {
  if (overrides) {
    const config = await routing(settings);
    validateTargets(config, overrides, config, current);
  }
};

/**
 * Reject invalid snapshots before saving a job.
 * @param {QueueDeps} deps - Queue services
 * @param {Record<string, unknown>} overrides - Project preferences
 * @param {string} provider - Provider id
 * @param {Parameters<typeof candidateTarget>[3] & {labels:string[],job:{kind:string,mode:'rw'|'ro'}}} input - Job fields
 * @returns {Promise<ReturnType<typeof candidateTarget>>} The checked target
 */
export const resolveTarget = async (deps, overrides, provider, input) => {
  if (input.nodeAffinity) {
    await validatePin(deps, input.nodeAffinity, provider, input.labels);
  }
  const config = await routing(deps.settings);
  const target = checkedTarget(config, overrides, provider, input);
  validateFallbacks(config, overrides, input.nodeAffinity);
  return target;
};

/**
 * Reads snapshots from current and pre-snapshot queued jobs.
 * @param {Row} row - Locked job
 * @returns {output<typeof nodeTargets>} The base and node targets
 */
export function savedTargets(row) {
  return parseInput(
    nodeTargets,
    row.node_targets
      ? fromJson(row.node_targets, null)
      : {
          base: { model: row.model ?? null, effort: row.effort ?? null },
          nodes: [],
        },
    'node targets'
  );
}

/** @param {Row} row - Current job
 * @param {number} [revision] - Expected job update stamp */
function assertRevision(row, revision) {
  const current = {
    provider: row.provider,
    model: row.model ?? '',
    effort: row.effort ?? '',
  };
  if (revision !== undefined && revision !== Number(row.updated_at)) {
    throw conflict('Job changed elsewhere', {
      current: { value: current, revision: Number(row.updated_at) },
    });
  }
}

/**
 * Resolve a queued job edit against its routing context.
 * @param {QueueDeps} deps - Queue services
 * @param {Row} row - Locked job
 * @param {string} provider - Provider after applying the edit
 * @param {{patch: z.output<typeof modelPatchSchema>, partial?: boolean}} edit - Model edit
 * @returns {Promise<ReturnType<typeof candidateTarget>>} The new target
 */
async function resolveModelEdit(deps, row, provider, { patch, partial }) {
  const project = await deps.projects.get(String(row.project_id));
  const saved =
    partial && provider === row.provider ? savedTargets(row) : undefined;
  return resolveTarget(deps, project.providerOverrides, provider, {
    ...patch,
    model: saved ? patch.model : (patch.model ?? undefined),
    nodeAffinity: row.node_affinity,
    labels: fromJson(row.labels, []),
    saved,
    job: { kind: String(row.kind), mode: row.mode },
  });
}

/**
 * A review that was retargeted after it was queued vouches for nothing on its
 * own: whoever may queue could pick who reviews their own work.
 *
 * @param {Row} row - Job before the edit
 * @param {Record<string, unknown>} metadata - Metadata to save
 * @param {Pick<Row, 'provider'|'model'|'effort'|'node_targets'>} next - Target
 * @returns {void}
 */
const noteRetarget = (row, metadata, next) => {
  const changed = /** @type {const} */ ([
    'provider',
    'model',
    'effort',
    'node_targets',
  ]).some(column => (next[column] ?? null) !== (row[column] ?? null));

  if (row.kind === 'review' && changed) {
    metadata.retargeted = true;
  }
};

/** Change the target under the same row lock as other queue controls.
 * @param {QueueDeps} deps - Queue services
 * @param {string} id - Job id
 * @param {z.input<typeof modelPatchSchema>} input - Target
 * @param {Actor & { partial?: boolean, revision?: number, mayChangeAccount?: boolean }} actor - Who changed it and how
 * @returns {Promise<Job>} Updated job
 */
export const setModel = async (deps, id, input, { by, ...actor }) => {
  const patch = parseInput(
    actor.partial ? modelPatchSchema : modelSchema,
    input,
    'model'
  );
  return deps.tx.run(async () => {
    const row = await lockJob(deps, id);
    assertRevision(row, actor.revision);
    const provider = patch.provider ?? row.provider;
    if (row.state !== 'queued') {
      throw conflict('Only queued jobs can change model');
    }
    const metadata = schedulingMetadata(row);
    const account = accountEdit(row, metadata, patch, actor);
    await changeAccount(deps, row, metadata, account);
    const edit = await resolveModelEdit(deps, row, provider, {
      patch,
      partial: actor.partial,
    });
    const { model, effort: level, targets } = edit;
    const available = resetProviderWait(row, metadata, provider);
    noteRetarget(row, metadata, {
      provider,
      model,
      effort: level,
      node_targets: targets,
    });
    await deps.store.run(
      'UPDATE jobs SET provider = ?, model = ?, effort = ?, node_targets = ?, available_at = ?, metadata = ?, updated_at = ? WHERE id = ?',
      [
        provider,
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
      provider,
      model,
      by,
    });

    return reload(deps, id);
  });
};

/**
 * Apply the node snapshot before checking rejected or exhausted models.
 * @param {Row} candidate - Queued job
 * @param {string} nodeId - Leasing node
 */
export const selectNodeTarget = (candidate, nodeId) => {
  if (!candidate.node_targets) {
    return;
  }
  const targets = savedTargets(candidate);
  const match = targets.nodes.find(node => node.nodeId === nodeId);
  const { model, effort: level } = match ?? targets.base;
  Object.assign(candidate, { model, effort: level });
};
