import { join } from 'node:path';

import { providerId } from '#config/fields.mjs';
import { providerDefault } from '#config/provider-default.mjs';
import { resolveQueue } from '#config/sections/merge-queue.mjs';
import { getProvider } from '#providers/registry.mjs';
import { roleProblem } from '#providers/roles.mjs';

import { selectAccount } from './account-lending.mjs';
import { gateCommand } from './agent-access.mjs';
import { continuesWork, invocationPermissions } from './completion-gate.mjs';
import { gpuEnv } from './gpu.mjs';
import { confinement } from './job-sandbox.mjs';
import { agentEnv, writeAgentFiles } from './launch-files.mjs';
import { assertServer } from './provider-server.mjs';

/** @import {Settings} from '#config/types.d.ts' */
/** @import {BuildOptions,Invocation} from '#providers/types.d.ts' */
/** @import {ExecutorRuntime,TrackedJob,LaunchSpec,ResolvedJob,AgentEndpoint,AgentEnvInput,GpuGrant} from './types.d.ts' */
/** @typedef {{options:BuildOptions,resolved:ResolvedJob,gate:LaunchSpec['gate'],endpoint:AgentEndpoint|null}} Inputs */

/**
 * A daemon reattaches to the same wrapper. A replacement after a lost
 * lease has no session state, so reserve the first retry only once.
 * @param {TrackedJob['state']['job']} job - Lease
 * @returns {boolean} Whether this is a replacement */
function alreadyStarted(job) {
  return Boolean(
    job.restart ||
    job.metadata.lostOn?.length ||
    job.attempts > 0 ||
    job.metadata.baseRequeues ||
    job.metadata.usageLimitRequeues ||
    // Any other free retry, such as after running out of memory. The queue
    // notes no unfinished work for its own jobs. A rerun has another job's.
    job.metadata.unfinished?.id === job.id ||
    (job.createdBy === 'merge-queue' && job.error)
  );
}

/** A satellite only uses a target sent separately by a primary that can
 * settle its usage. Older satellites ignore that field.
 * @param {ExecutorRuntime} runtime - Worker
 * @param {TrackedJob} item - Job
 * @param {Settings} all - Effective settings
 * @param {Inputs} input - Author launch
 * @returns {Promise<Invocation|undefined>} Fresh turn if available */
export async function prepareFix(runtime, item, all, input) {
  const { job } = item.state;
  const {
    resolved: { workspace, project },
    gate,
  } = input;
  if (!gate || !gate.commands.length || !continuesWork(job, workspace)) {
    return;
  }
  const target = job.agent
    ? job.firstFixModel
    : resolveQueue(all.mergeQueue, project.providerOverrides).firstFixModel;
  if (!target) {
    return;
  }
  const [name, ...parts] = target.split(':');
  const provider = providerId.parse(name);
  const model =
    parts.join(':') || providerDefault(all.providers, provider).model;
  if (provider === job.provider && model === item.state.model) {
    return;
  }
  const spent = alreadyStarted(job);
  gate.firstFix = { target, spent, base: workspace.baseCommit ?? undefined };
  if (spent) {
    return;
  }
  try {
    const result = await buildFix(runtime, item, all, {
      ...input,
      provider,
      model,
    });
    if (result) {
      const { fresh, accountId } = result;
      const { parser, command, args } = fresh;
      gate.firstFix.invocation = {
        provider,
        model,
        parser,
        command,
        args,
        accountId,
        confine: confinement(fresh, workspace),
      };
      return fresh;
    }
  } catch {
    // A missing account or CLI consumes one retry only if a check fails.
  }
}

/** Reuse the job's permissions and login for a model change, and the
 * normal detection and login isolation for a different provider.
 * @param {ExecutorRuntime} runtime - Worker
 * @param {TrackedJob} item - Job
 * @param {Settings} all - Effective settings
 * @param {Inputs & {provider:keyof Settings['providers'],model:string|null}} input - Fresh launch
 * @returns {Promise<{fresh:Invocation,accountId:string|null}|undefined>} Selected invocation */
async function buildFix(
  runtime,
  item,
  all,
  { resolved, options, provider, model, endpoint }
) {
  const { job } = item.state;
  const same = provider === job.provider;
  let { detected, account } = resolved;
  if (!same) {
    detected = await runtime.detector.detect(provider, all.providers, {
      force: provider === 'claude' && all.security.gate.enabled,
    });
  }
  if (
    roleProblem(
      provider,
      { role: 'swarm', jobMode: job.mode, model, providers: all.providers },
      detected
    )
  ) {
    return;
  }
  await assertServer(runtime, provider);
  if (!same) {
    account = await selectAccount(runtime, item, provider);
  }
  const permissions = await invocationPermissions(
    { ...job, provider, model },
    { ...resolved, detected },
    all
  );
  const hook = await gateCommand(runtime, endpoint, provider);
  const fresh = getProvider(provider).buildExec({
    ...options,
    ...permissions,
    settings: all.providers[provider],
    model,
    effort: null,
    account,
    detected,
    gateCommand: hook,
    promptFile: join(runtime.paths.job(job.id).scratch, 'first-fix'),
    resultFile: undefined,
  });
  if (!same) {
    await writeAgentFiles(runtime, item, fresh);
  }
  return { fresh, accountId: account?.id ?? null };
}

/** Pass credentials through the launcher environment only, never launch.json.
 * @param {ExecutorRuntime} runtime - Worker
 * @param {AgentEnvInput} environment - Author launch
 * @param {GpuGrant|null|undefined} gpu - Same job allocation
 * @param {Invocation} [fix] - Optional check repair
 * @returns {Promise<Record<string,string>>} Wrapper environment */
export async function launchEnvironment(runtime, environment, gpu, fix) {
  const env = await agentEnv(runtime, environment);
  if (fix) {
    const other = await agentEnv(runtime, { ...environment, invocation: fix });
    env.VESPIARY_FIX_ENV = JSON.stringify({ ...other, ...gpuEnv(gpu) });
  }
  return { ...env, ...gpuEnv(gpu) };
}
