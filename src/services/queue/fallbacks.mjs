import { modelId, providerId } from '#config/fields.mjs';
import { validReset } from '#providers/limits.mjs';
import { roleProblem } from '#providers/roles.mjs';

import { toJson } from '../utils.mjs';
import { schedulingMetadata } from './metadata.mjs';
import { defaultModel, eligibleAccount } from './model.mjs';

/** @import { Settings } from '#config/types.d.ts' */
/** @import { Row } from '#store/types.d.ts' */
/** @import { QueueDeps,LeaseRequest } from '../types.d.ts' */

/**
 * Reuse the account picker’s eligibility checks without marking an account used.
 * @param {QueueDeps} deps - Queue services
 * @param {LeaseRequest} request - Node login status
 * @returns {Promise<{remote?:string[],reported?:boolean,swarm:Settings['swarm'],reasons:Map<string,string>}>} Order and public explanations
 */
export const fallbackPolicy = async (deps, request) => {
  const swarm = await deps.settings.get('swarm');

  const reasons = new Map(
    (request.signedOut ?? []).map(id => [id, 'is signed out'])
  );
  if (request.unavailable) {
    for (const [id, reason] of Object.entries(request.unavailable)) {
      reasons.set(id, reason);
    }
  }
  if (!request.noFileProjects) {
    await accountReasons(deps.accounts, reasons);
  }
  return {
    swarm,
    reasons,
    remote: request.noFileProjects
      ? (request.verifiedProviders ?? [])
      : undefined,
    reported: Boolean(request.unavailable),
  };
};

/**
 * Check the executing node's accounts without reserving one.
 * @param {QueueDeps['accounts']} service - Node account picker
 * @param {Map<string,string>} reasons - Excluded providers
 */
export const accountReasons = async (service, reasons) => {
  const accounts = await service.list();
  for (const provider of new Set(accounts.map(a => a.provider))) {
    if (
      !accounts.some(
        account => account.provider === provider && account.enabled
      )
    ) {
      reasons.set(provider, 'has no enabled accounts');
      continue;
    }
    const free = await service.candidates(provider);
    if (free.length) {
      continue;
    }
    const weekly = accounts.some(
      a =>
        a.enabled &&
        a.provider === provider &&
        /weekly/i.test(a.lastError ?? '')
    );
    reasons.set(
      provider,
      weekly
        ? 'hit its weekly limit'
        : 'has no account outside cooldown or usage limits'
    );
  }
};

/**
 * A model rejection lasts for this job. Quota failures expire at reset.
 * @param {Row} metadata - Scheduling history
 * @param {string} provider - Provider id
 * @param {string|null} model - Selected model
 * @param {number} now - Lease time
 */
const exhausted = (metadata, provider, model, now) => {
  const until = metadata.attemptedTargets?.[JSON.stringify([provider, model])];
  return (
    until === null ||
    until > now ||
    metadata.providerCooldowns?.[provider] > now
  );
};

/**
 * @param {Row} row - Current target
 * @param {Row} metadata - Scheduling history
 */
const rejected = (row, metadata) =>
  metadata.attemptedTargets?.[JSON.stringify([row.provider, row.model])] ===
  null;

/**
 * More specific chains override, but no narrower scope may widen access.
 * @param {Settings['swarm']} swarm - Policy
 * @param {Row} row - Job
 */
const policyFor = (swarm, row) => {
  const project = swarm.projectPolicies?.[row.project_id];
  const job = swarm.jobPolicies?.[row.id];
  const chain = job?.fallbacks ?? project?.fallbacks ?? swarm.fallbacks;
  const original = schedulingMetadata(row).fallback?.original;
  const primary = providerId.safeParse(original?.provider);
  const model = modelId.safeParse(original?.model);
  const targets = [...chain];
  if (primary.success && primary.data !== row.provider) {
    targets.push(
      model.success ? `${primary.data}:${model.data}` : primary.data
    );
  }
  return {
    chain: targets,
    /** @param {string} provider - Provider to check */
    allowed: (/** @type {string} */ provider) =>
      [swarm, project, job].every(
        p =>
          !p?.allowedProviders || p.allowedProviders.some(id => id === provider)
      ),
  };
};

/**
 * Resolve a replacement before claiming, preserving node and role restrictions.
 * @param {QueueDeps} deps - Services
 * @param {Row} row - Queued job
 * @param {{remote?:string[],reported?:boolean,swarm:Settings['swarm'],reasons:Map<string,string>,skip:string[]}} options - Policy and availability
 * @returns {Promise<{provider:string,effort?:string,model:string|null}|null>} First eligible target
 */
const replacement = async (deps, row, options) => {
  const { swarm, reasons, skip, reported } = options;
  const project = await deps.projects.get(row.project_id);
  const providers = await deps.settings.get('providers');
  const metadata = schedulingMetadata(row);
  const { chain: fallbacks, allowed } = policyFor(swarm, row);
  const retryModel = rejected(row, metadata);
  const current =
    providers[/** @type {keyof typeof providers} */ (row.provider)];
  const choices = retryModel
    ? [
        ...current.preferredModels.map(model => `${row.provider}:${model}`),
        ...fallbacks,
      ]
    : fallbacks;
  for (const spec of choices) {
    const [target, effort] = spec.split('@');
    const [provider, ...parts] = target.split(':');
    if (
      !allowed(provider) ||
      (!retryModel && provider === row.provider) ||
      reasons.has(provider) ||
      skip.includes(provider)
    ) {
      continue;
    }
    const eligible = await eligibleAccount(deps, row, provider, options);
    if (!eligible) {
      continue;
    }
    /** @type {string|null} */
    let model = parts.join(':').trim();
    if (!model) {
      model = await defaultModel(deps, project.providerOverrides, provider);
    }
    if (exhausted(metadata, provider, model, deps.clock.now())) {
      continue;
    }
    const settings =
      providers[/** @type {keyof typeof providers} */ (provider)];
    const effective = reported
      ? { ...providers, [provider]: { ...settings, enabled: true } }
      : providers;
    if (
      !roleProblem(provider, {
        providers: effective,
        model,
        role: row.kind === 'review' ? 'review' : 'swarm',
        jobMode: row.mode,
      })
    ) {
      return { provider, model, effort };
    }
  }
  return null;
};

/**
 * A null result keeps the job queued. A job that hit its own CLI limit
 * may leave early only on another provider.
 * @param {QueueDeps} deps - Services
 * @param {Row} candidate - Queued job
 * @param {{remote?:string[],reported?:boolean,swarm:Settings['swarm'],reasons:Map<string,string>,skip:string[],now:number}} options - Routing constraints
 * @returns {Promise<{provider:string,effort?:string,model:string|null,reason:string}|false|null>} Replacement, false for original, null to wait
 */
export const routeJob = async (deps, candidate, options) => {
  const { now } = options;
  const metadata = schedulingMetadata(candidate);

  if ('invalidProviderPolicy' in options.swarm) {
    return resolveCapacity(deps, candidate, options, 'invalid provider policy');
  }
  let reason = await providerReason(deps, candidate, options);
  if (reason === null) {
    return null;
  }
  if (rejected(candidate, metadata)) {
    reason = 'rejected the model';
  } else if (exhausted(metadata, candidate.provider, candidate.model, now)) {
    reason = 'hit its usage limit';
  }
  if (Number(candidate.available_at) > now) {
    if (metadata.usageLimitUntil !== Number(candidate.available_at)) {
      return null;
    }
    reason = /weekly/i.test(candidate.error ?? '')
      ? 'hit its weekly limit'
      : 'hit its usage limit';
  }
  if (candidate.account_id) {
    const free = await deps.accounts.candidates(candidate.provider);
    if (!free.some(a => a.id === candidate.account_id)) {
      reason = 'pinned account unavailable';
    }
  }
  if (!reason) {
    return false;
  }
  return resolveCapacity(deps, candidate, options, reason);
};
/**
 * Keep the earliest known reset visible without sleeping past a new login.
 * @param {QueueDeps} deps - Services
 * @param {Row} candidate - Job
 * @param {Parameters<typeof routeJob>[2]} options - Constraints
 * @param {string} reason - Why the target is blocked
 */
const resolveCapacity = async (deps, candidate, options, reason) => {
  const { now } = options;
  const metadata = schedulingMetadata(candidate);

  let target = null;
  if (
    reason !== 'pinned account unavailable' &&
    (!candidate.account_id || rejected(candidate, metadata))
  ) {
    target = await replacement(deps, candidate, options);
  }
  const accounts = await deps.accounts.list({ enabled: true });

  const resets = waitingResets(candidate, accounts, options);
  if (!target) {
    const waiting = {
      reason,
      until: resets.length ? Math.min(...resets) : null,
    };
    if (
      JSON.stringify(metadata.waitingForCapacity) !== JSON.stringify(waiting)
    ) {
      if (reason === 'invalid provider policy') {
        await deps.tx.append(
          'alert',
          { kind: 'job', id: candidate.id },
          { kind: 'provider.policy', level: 'error', text: reason }
        );
      }
      metadata.waitingForCapacity = waiting;
      await deps.store.run(
        "UPDATE jobs SET metadata = ? WHERE id = ? AND state = 'queued'",
        [toJson(metadata), candidate.id]
      );
    }
  } else {
    const until =
      metadata.providerCooldowns?.[candidate.provider] ??
      accounts.find(
        a => a.provider === candidate.provider && (a.cooldownUntil ?? 0) > now
      )?.cooldownUntil;
    if (validReset(until, now) !== null && until > now) {
      return {
        ...target,
        reason: `${reason} until ${new Date(until).toISOString()}`,
      };
    }
  }
  return target ? { ...target, reason } : null;
};

/**
 * Persist the decision inside the lease transaction so replays see it too.
 * @param {QueueDeps} deps - Services
 * @param {Row} candidate - Original job
 * @param {{provider:string,effort?:string,model:string|null,reason:string}} target - Replacement
 * @returns {Promise<void>}
 */
export const recordFallback = async ({ store }, candidate, target) => {
  const metadata = schedulingMetadata(candidate);
  delete metadata.usageLimitUntil;
  delete metadata.waitingForCapacity;
  metadata.fallback = {
    original: metadata.fallback?.original ?? {
      provider: candidate.provider,
      model: candidate.model,
    },
    from: candidate.provider,
    model: candidate.model,
    to: target.provider,
    toModel: target.model,
    effort: target.effort,
    reason: `Ran on ${target.provider} because ${candidate.provider} ${target.reason}`,
  };
  await store.run(
    'UPDATE jobs SET provider = ?, model = ?, available_at = NULL, metadata = ? WHERE id = ?',
    [target.provider, target.model, toJson(metadata), candidate.id]
  );
};

/**
 * Stop a rejected model at exhaustion even when retries remain.
 * @param {QueueDeps} deps - Queue services
 * @param {Row} row - Failed attempt
 */
export const rejectModel = async (deps, row) => {
  const metadata = schedulingMetadata(row);
  metadata.attemptedTargets = {
    ...metadata.attemptedTargets,
    [JSON.stringify([row.provider, row.model])]: null,
  };
  row.metadata = toJson(metadata);
  if (row.account_id) {
    const free = await deps.accounts.candidates(row.provider);
    if (!free.some(a => a.id === row.account_id)) {
      return true;
    }
  }
  const swarm = await deps.settings.get('swarm');
  return replacement(deps, row, {
    swarm,
    reasons: new Map(),
    skip: [],
    reported: true,
  });
};

/**
 * @param {QueueDeps} deps - Services
 * @param {Row} candidate - Current job
 * @param {Parameters<typeof routeJob>[2]} options - Node report and policy
 */
const providerReason = async (deps, candidate, options) => {
  const { now, reasons } = options;
  const metadata = schedulingMetadata(candidate);
  const { allowed } = policyFor(options.swarm, candidate);
  if (candidate.account_id) {
    const accounts = await deps.accounts.list({ provider: candidate.provider });
    if (!accounts.some(a => a.id === candidate.account_id)) {
      const text = `account ${candidate.account_id} was deleted: unpin or retry on another account`;
      const result = await deps.store.run(
        "UPDATE jobs SET state='parked', error=?,finished_at=?,updated_at=? WHERE id=? AND state='queued'",
        [text, now, now, candidate.id]
      );
      if (result.changes) {
        await deps.tx.append(
          'alert',
          { kind: 'job', id: candidate.id },
          { kind: 'account.deleted', level: 'error', text }
        );
      }
      return null;
    }
  }
  let reason = allowed(candidate.provider)
    ? reasons.get(candidate.provider)
    : 'is blocked';
  if (reason === 'is unverified' && !metadata.fallback) {
    reason = undefined;
  }
  if (metadata.fallback) {
    const verified = await eligibleAccount(
      deps,
      candidate,
      candidate.provider,
      options
    );
    if (!verified) {
      reason = 'is unverified';
    }
  }
  return reason;
};
/**
 * @param {Row} candidate - Job
 * @param {import('../types.d.ts').Account[]} accounts - Enabled accounts
 * @param {Parameters<typeof routeJob>[2]} options - Policy
 */
const waitingResets = (candidate, accounts, options) => {
  const { now } = options;
  const metadata = schedulingMetadata(candidate);
  const { chain, allowed } = policyFor(options.swarm, candidate);
  const ids = candidate.account_id
    ? [candidate.provider]
    : [candidate.provider, ...chain.map(spec => spec.split(/[:@]/)[0])];
  return ids
    .filter(allowed)
    .map(id => {
      const accountTimes = accounts
        .filter(
          a =>
            a.provider === id &&
            (!candidate.account_id || candidate.account_id === a.id)
        )
        .map(a => a.cooldownUntil ?? 0);
      return Math.max(
        metadata.providerCooldowns?.[id] ?? 0,
        accountTimes.length ? Math.min(...accountTimes) : 0
      );
    })
    .filter(time => time > now && validReset(time, now) !== null);
};
