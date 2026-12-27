import { resolveQueue } from '#config/sections/merge-queue.mjs';
import { minimalEnv } from '#core/process.mjs';
import { effectivePolicy } from '#git/policy.mjs';
import { grokChecks } from '#providers/grok/permissions.mjs';

import { readerFor } from './check-report.mjs';
import { SETUP_ENV } from './constants.mjs';
import { isIntegration } from './integration-job.mjs';

/** @import {Settings} from '#config/types.d.ts' */
/** @import {ExecJob, LaunchSpecInput, LaunchSpec, ResolvedJob, TrackedJob, Workspace} from './types.d.ts' */

/** Integration jobs have their own baseline-aware checks after integration. An
 * agent that repairs one runs those that the queue saw pass on the target. Other
 * agents run the shorter list for jobs, if theirs may (`mergeQueue.jobChecks`).
 * @param {TrackedJob['state']['job']} job - Job to check
 * @param {Settings} all - Instance settings
 * @returns {string[][]} Checks to run before its commit */
function completionChecks(job, all) {
  if (job.mode !== 'rw' || job.kind !== 'agent') {
    return [];
  }
  if (isIntegration(job)) {
    return (job.metadata.repairFrom && job.metadata.checks) || [];
  }
  return (
    job.jobChecks ??
    resolveQueue(all.mergeQueue, job.project?.providerOverrides ?? {}).checks
  );
}

/** The pre-push commands of a job, which only writable Git jobs have.
 * @param {TrackedJob} item - The job
 * @param {Workspace} workspace - Its workspace
 * @param {Settings['gitPolicy']} defaults - Instance policy
 * @returns {NonNullable<LaunchSpec['prePush']>} The commands in order
 */
function pushHooks({ state: { job, push } }, workspace, defaults) {
  if (!push || job.mode !== 'rw' || !workspace.isGit) {
    return [];
  }
  const policy = effectivePolicy(
    defaults,
    job.project?.providerOverrides ?? {}
  );
  const hooks = [...policy.prePush];
  if (policy.repoPrePush) {
    hooks.push({
      command: [
        'git',
        'hook',
        'run',
        '--ignore-missing',
        'pre-push',
        '--',
        'origin',
        job.project?.source ?? 'origin',
      ],
      cwd: '.',
      timeoutSeconds: 300,
      failure: 'block',
    });
  }
  return hooks;
}

/** What an agent's work must pass before Vespiary commits and pushes it.
 * @param {TrackedJob} item - The job
 * @param {Workspace} workspace - Its workspace
 * @param {Settings} all - Instance settings
 * @returns {{commands:string[][],prePush:NonNullable<LaunchSpec['prePush']>,blocking:string[][]}}
 * The checks, the hooks after them, and every command that can stop the commit */
export function requirements(item, workspace, all) {
  const commands = completionChecks(item.state.job, all);
  const prePush = pushHooks(item, workspace, all.gitPolicy);
  const strict = prePush.filter(hook => hook.failure === 'block');
  return {
    commands,
    prePush,
    blocking: [...commands, ...strict.map(hook => hook.command)],
  };
}

/** Whether an agent can be asked to go on with its checkout, which integration
 * jobs and jobs that only read cannot.
 * @param {TrackedJob['state']['job']} job - The job
 * @param {Workspace} workspace - Its workspace
 * @returns {boolean} True when it can */
export function continuesWork(job, workspace) {
  return (
    job.mode === 'rw' &&
    job.kind === 'agent' &&
    !isIntegration(job) &&
    workspace.isGit
  );
}

/** Prepare configured checks and a continuation of the original provider invocation.
 * @param {string[][]} commands - Project checks
 * @param {string[]} continuation - Provider continuation template
 * @param {NodeJS.ProcessEnv} env - Executor environment
 * @param {string} root - Trusted worktree root
 * @returns {{ commands: string[][]; root: string; resumeArgs: string[]; env: string[]; }}
 * The commands, continuation arguments, and allowed environment keys.
 */
export function gateSpec(commands, continuation, env, root) {
  return {
    commands,
    root,
    resumeArgs: continuation,
    env: [...Object.keys(minimalEnv(env)), ...SETUP_ENV, 'HOME'],
  };
}

/** Avoid treating a session identifier as a command-line option.
 * @param {string[]} args - Provider continuation template
 * @param {string|null} session - Provider session identifier
 * @returns {string[] | null} Null when no session identifier can be used.
 */
export function resumeArgs(args, session) {
  if (
    !session ||
    !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,199}$/.test(session) ||
    !args.some(arg => arg.includes('VESPIARY_RESUME_SESSION'))
  ) {
    return null;
  }
  return args.map(arg => arg.replace('VESPIARY_RESUME_SESSION', session));
}

/**
 * What a provider's own permissions depend on. Grok needs one for each check,
 * also during read-only jobs and reviews.
 * @param {ExecJob} job - Job being prepared, with the
 * shorter list of checks if it may run that
 * @param {ResolvedJob} resolved - Checkout and backend
 * @param {Settings} all - Instance defaults
 * @returns {Promise<{ instructionCwd: string; review: boolean; checkCommands: string[] | undefined; }>}
 * What the launch permissions depend on.
 */
export async function invocationPermissions(
  job,
  { project, workspace, detected },
  all
) {
  let checkCommands;
  if (job.provider === 'grok' && detected.via === 'cli') {
    const gate =
      job.mode === 'rw' && job.kind === 'agent' && !isIntegration(job);
    const settings = project.providerOverrides;
    checkCommands = await grokChecks(workspace.cwd, [
      ...resolveQueue(all.mergeQueue, settings).checks,
      ...(gate ? (job.jobChecks ?? []) : []),
      ...effectivePolicy(all.gitPolicy, settings).landing.checks,
    ]);
  }
  return {
    instructionCwd: workspace.cwd,
    review: job.kind === 'review',
    checkCommands,
  };
}
/** Only a fresh Git checkout can give the author evidence of the original base.
 * @param {ResolvedJob & {job:TrackedJob['state']['job']}} resolved - Prepared job
 * @param {string[][]} commands - Actual job checks
 * @param {Settings} all - Instance policy
 * @returns {LaunchSpecInput['comparison']} Reader bindings and comparison base */
export function comparisonFor({ job, project, workspace }, commands, all) {
  if (job.createdBy === 'merge-queue' && job.mode === 'ro') {
    const input = job.metadata.comparison;
    return {
      readers: input?.readers,
      checkBase: input?.checkBase,
      targetRuns: input?.targetRuns,
    };
  }
  if (!workspace.isGit || isIntegration(job)) {
    return;
  }
  const policy = resolveQueue(all.mergeQueue, project.providerOverrides);
  const readers = commands.map(
    command => readerFor(command, policy.checkReaders) ?? null
  );
  if (!readers.some(Boolean)) {
    return;
  }
  return {
    readers,
    checkBase: workspace.created
      ? (workspace.baseCommit ?? undefined)
      : undefined,
    allowInherited: policy.allowBaselineFailures && !policy.pauseOnRedBase,
  };
}
