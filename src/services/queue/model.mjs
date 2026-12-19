import { z } from 'zod';

import { PROVIDER_IDS } from '#config/constants.mjs';
import { modelId } from '#config/fields.mjs';
import { conflict, invalid } from '#core/errors.mjs';
import { requiresVerification } from '#providers/registry.mjs';

import { parseInput, toJson } from '../utils.mjs';
import { schedulingMetadata } from './metadata.mjs';
import { jobSubject, lockJob, reload } from './rows.mjs';

/** @import {Row} from '#store/types.d.ts' */
/** @import { Actor, Job, QueueDeps } from '../types.d.ts' */

export const modelSchema = z.strictObject({
  provider: z.enum(PROVIDER_IDS),
  model: modelId.nullable().optional(),
});

/**
 * Snapshot defaults so a later settings edit cannot change a queued job.
 * @param {QueueDeps} deps - Queue services
 * @param {Record<string, unknown>} overrides - Project overrides
 * @param {string} provider - Provider id
 * @returns {Promise<string|null>} Model or CLI default
 */
export const defaultModel = async (deps, overrides, provider) => {
  const override = overrides[provider];
  const name =
    typeof override === 'object' && override && 'model' in override
      ? override.model
      : override;
  if (typeof name === 'string' && name.trim()) {
    return parseInput(modelId, name, 'model');
  }
  const providers = await deps.settings.get('providers');
  const settings = providers[/** @type {keyof typeof providers} */ (provider)];
  const swarm = await deps.settings.get('swarm');
  return (
    settings.preferredModels[0] ??
    (provider === swarm.provider ? swarm.model : null) ??
    ('model' in settings ? settings.model : null)
  );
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
    let model = data.model;
    if (!model) {
      model = await defaultModel(
        deps,
        project.providerOverrides,
        data.provider
      );
    }
    const metadata = schedulingMetadata(row);
    let available = row.available_at;
    if (row.provider !== data.provider) {
      if (metadata.usageLimitUntil === Number(available)) {
        available = null;
      }
      delete metadata.usageLimitUntil;
      delete metadata.waitingForCapacity;
    }
    await deps.store.run(
      'UPDATE jobs SET provider = ?, model = ?, available_at = ?, metadata = ?, updated_at = ? WHERE id = ?',
      [data.provider, model, available, toJson(metadata), deps.clock.now(), id]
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
 * @param {QueueDeps} deps - Services
 * @param {Row} row - Job
 * @param {string} provider - Candidate provider
 * @param {{swarm:{verificationHours:number},remote?:string[]|null,reasons?:Map<string,string>}} options - Policy and satellite verification
 */
export const eligibleAccount = async (
  deps,
  row,
  provider,
  { swarm, remote, reasons }
) => {
  if (row.account_id && provider !== row.provider) {
    return false;
  }
  const free = await deps.accounts.candidates(provider);
  const selected = free.find(a => !row.account_id || a.id === row.account_id);
  if (
    (row.account_id && !selected) ||
    (selected && reasons?.has(selected.id))
  ) {
    return false;
  }
  // Older satellites report signed-out providers but no verified alternatives.
  if (remote === null) {
    return (
      provider === row.provider &&
      !schedulingMetadata(row).fallback &&
      !requiresVerification(provider)
    );
  }
  if (remote) {
    return remote.includes(provider);
  }
  return deps.accounts.verified(provider, selected, {
    hours: swarm.verificationHours,
    allowLogin: true,
  });
};
/**
 * @param {QueueDeps} deps - Services
 * @param {string|null|undefined} id - Pin
 * @param {string} provider - Requested provider
 */
export const checkPin = async (deps, id, provider) => {
  if (!id) {
    return;
  }
  const account = await deps.accounts.get(id);
  if (account.provider !== provider) {
    throw invalid('Pinned account belongs to another provider');
  }
};
