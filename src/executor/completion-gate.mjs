import { isDeepStrictEqual } from 'node:util';

import { resolveQueue } from '#config/sections/merge-queue.mjs';
import { minimalEnv } from '#core/process.mjs';
import { requestedBranch } from '#git/branches/work-target.mjs';
import { effectivePolicy } from '#git/policy.mjs';
import { adapterFallback } from '#providers/acp/record.mjs';
import { grokChecks } from '#providers/grok/permissions.mjs';
import { malformedJson, readBlock } from '#src/review/contract.mjs';

import { readerFor } from './check-report.mjs';
import { namesAgent } from './commit-message.mjs';
import { SETUP_ENV } from './constants.mjs';
import { isIntegration } from './integration-job.mjs';

/** @import {Settings} from '#config/types.d.ts' */
/** @import {BuildOptions, Invocation} from '#providers/types.d.ts' */
/** @import {CollectedOutput, ExecJob, ExecutorRuntime, LaunchSpecInput, LaunchSpec, ResolvedJob, TrackedJob, Workspace} from './types.d.ts' */
/** @import {JobStatus} from './wrapper-types.d.ts' */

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

/** A command's own `network` wins over the project's setting.
 * @param {Settings['gitPolicy']['prePush'][number]} hook - A push command
 * @param {Settings['gitPolicy']} policy - The policy of its project
 * @returns {NonNullable<LaunchSpec['prePush']>[number]} It, with what it may reach
 */
function withReach(hook, { hookNetwork, hookHosts }) {
  if (hook.network !== undefined || hookNetwork === 'none') {
    return hook;
  }
  return hookNetwork === 'all'
    ? { ...hook, network: true }
    : { ...hook, hosts: hookHosts };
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
  return hooks.map(hook => withReach(hook, policy));
}

/** Only a checkout that this job made tells what it changed. A satellite's own
 * checks always run.
 * @param {TrackedJob['state']['job']} job - The job
 * @param {Workspace} workspace - Its workspace
 * @param {string[][]} commands - What its gate runs
 * @returns {NonNullable<LaunchSpec['gate']>['optional']} What it may leave out */
function optionalOf(job, workspace, commands) {
  const { jobSteps, ownChecks = [] } = job;
  if (
    !jobSteps ||
    job.mode !== 'rw' ||
    job.kind !== 'agent' ||
    isIntegration(job) ||
    !workspace.created ||
    !workspace.baseCommit
  ) {
    return;
  }
  const at = commands.map(command => JSON.stringify(command));
  const own = new Set(ownChecks.map(command => JSON.stringify(command)));
  const steps = jobSteps.steps.flatMap(step => {
    const key = JSON.stringify(step.command);
    const index = at.indexOf(key);
    return index < 0 || own.has(key) ? [] : [{ ...step, index }];
  });
  const { everything, named } = jobSteps;
  return steps.length
    ? { base: workspace.baseCommit, everything, named, steps }
    : undefined;
}

/** What an agent's work must pass before Vespiary commits and pushes it.
 * @param {TrackedJob} item - The job
 * @param {Workspace} workspace - Its workspace
 * @param {Settings} all - Instance settings
 * @returns {{commands:string[][],prePush:NonNullable<LaunchSpec['prePush']>,blocking:string[][],optional?:NonNullable<LaunchSpec['gate']>['optional']}}
 * The checks, the hooks after them, every command that can stop the commit,
 * and which checks the author may leave out */
export function requirements(item, workspace, all) {
  const { job } = item.state;
  // The queue of another branch may never run the full list on this work.
  const ref = job.baseRef ?? job.project?.defaultBranch ?? '';
  if (
    !workspace.checkedOutBase ||
    workspace.checkedOutBase !== requestedBranch(ref)
  ) {
    job.jobChecks = undefined;
    job.jobSteps = undefined;
  }
  const commands = completionChecks(job, all);
  const prePush = pushHooks(item, workspace, all.gitPolicy);
  const strict = prePush.filter(hook => hook.failure === 'block');
  const optional = optionalOf(job, workspace, commands);
  // The prompt names what the author may leave out, and nothing else.
  if (job.jobSteps) {
    job.jobSteps = optional;
  }
  return {
    ...(optional && { optional }),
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

/** @param {ReturnType<typeof requirements>} required - What the work must pass
 * @param {string[]} continuation - Provider continuation template
 * @param {NodeJS.ProcessEnv} env - Executor environment
 * @param {string} root - Trusted worktree root
 * @returns {NonNullable<LaunchSpec['gate']>} The gate of a job, with what its
 * author may leave out */
export function gateFor({ commands, optional }, continuation, env, root) {
  const spec = gateSpec(commands, continuation, env, root);
  return optional ? { ...spec, optional } : spec;
}

/** Keeps what a job's delivery and its reviewer ask about its gate, and why it
 * ran the CLI instead of the ACP adapter.
 * @param {TrackedJob['state']['job']} job - Finished job
 * @param {JobStatus} status - Wrapper result
 * @param {Record<string,unknown>} metadata - Completion evidence */
export function noteGate(job, status, metadata) {
  Object.assign(metadata, adapterFallback(status));
  metadata.gatePassed = status.gatePassed ?? false;
  if (status.gatePassed !== undefined) {
    metadata.gateChecks = job.jobChecks ? 'jobChecks' : 'checks';
    job.leftOut = status.checksLeftOut;
    metadata.checksLeftOut = status.checksLeftOut ?? null;
  }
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
 * What a provider's own permissions and settings depend on. Grok needs one for
 * each check, also during read-only jobs and reviews.
 * @param {ExecJob} job - Job being prepared, with the
 * shorter list of checks if it may run that
 * @param {ResolvedJob} resolved - Checkout and backend
 * @param {Settings} all - Instance defaults
 * @returns {Promise<{ instructionCwd: string; review: boolean; checkCommands: string[] | undefined; noCoAuthor: boolean; }>}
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
    noCoAuthor: namesAgent(project),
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

const reportTags = /^```(vespiary-review|vespiary-triage)\r?$/gm;

/** Parse the original tokens with just the omitted outer brace added.
 * @param {string} report - Original reviewer output
 * @returns {{ tag:string, fence:string, prefix:string, value:unknown }|undefined}
 * The terminal block and its provable contents
 */
export function repairEvidence(report) {
  const opening = [...report.matchAll(reportTags)].at(-1);
  if (!opening || readBlock(report, opening[1]).reason !== malformedJson) {
    return;
  }
  const tag = opening[1];
  const appended = report.trimEnd().replace(/```$/, '}\n```');
  const expected = readBlock(appended, tag);
  if (!expected.reason) {
    return {
      tag,
      fence: opening[0].trimEnd(),
      prefix: report.slice(0, opening.index),
      value: expected.value,
    };
  }
}

/** Check the whole retained report, including prose and the combined size.
 * @param {NonNullable<ReturnType<typeof repairEvidence>>} evidence - Original evidence
 * @param {string} reply - Correction from the same session
 * @returns {boolean} Whether the reply only repairs the JSON syntax
 */
function preservesReport({ tag, fence, prefix, value }, reply) {
  const corrected = readBlock(prefix + reply, tag);
  return (
    reply.split(/\r?\n/, 1)[0] === fence &&
    [...reply.matchAll(reportTags)].length === 1 &&
    !corrected.reason &&
    isDeepStrictEqual(value, corrected.value)
  );
}

/** Put a correction into the report, if it is one.
 * @param {NonNullable<ReturnType<typeof repairEvidence>>} evidence - Original evidence
 * @param {CollectedOutput} before - The review
 * @param {CollectedOutput} reply - The turn after it
 * @returns {string} The corrected report, or the original one
 */
export function correctedReport(evidence, before, reply) {
  const same =
    !reply.isError &&
    reply.sessionId === before.sessionId &&
    preservesReport(evidence, reply.finalText);
  return same ? evidence.prefix + reply.finalText : before.finalText;
}

/**
 * Keep the author's original continuation for the gate and moving bases.
 * @param {ExecutorRuntime} runtime - Worker
 * @param {TrackedJob['state']['job']} job - Author
 * @param {{required:ReturnType<typeof requirements>,workspace:Workspace,options:BuildOptions,reviewExport:boolean}} input - Launch
 * @param {(opts: BuildOptions) => Invocation} build - The author's invocation
 * @returns {{resume:string[],completionGate:LaunchSpec['gate']}} Session template and checks */
export function continuations(
  runtime,
  job,
  { required, workspace, options, reviewExport },
  build
) {
  const checked = required.commands.length + required.prePush.length > 0;
  const continues = continuesWork(job, workspace);
  const resume =
    checked || continues || reviewExport
      ? build({ ...options, sessionId: 'VESPIARY_RESUME_SESSION' }).args
      : [];
  /** @type {LaunchSpec["gate"]} */
  const completionGate = checked
    ? gateFor(required, resume, runtime.baseEnv, workspace.root)
    : undefined;
  return { resume: continues || reviewExport ? resume : [], completionGate };
}
