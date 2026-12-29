import { landPolicy } from '#config/sections/merge-queue.mjs';
import { minimalEnv } from '#core/process.mjs';
import { requestedBranch } from '#git/branches/work-target.mjs';
import { effectivePolicy } from '#git/policy.mjs';
import { grokChecks } from '#providers/grok/permissions.mjs';

import { SETUP_ENV } from './constants.mjs';
import { isIntegration } from './integration-job.mjs';

/** @import {Settings} from '#config/types.d.ts' */
/** @import {ExecJob, ResolvedJob} from './types.d.ts' */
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
 * Integration jobs have separate baseline-aware checks. Grok also needs
 * permission to run checks during read-only jobs and reviews.
 * @param {ExecJob} job - Job being prepared, with the
 * shorter list of checks if it may run that
 * @param {ResolvedJob} resolved - Checkout and backend
 * @param {Settings} all - Instance defaults
 * @returns {Promise<{ commands: string[][]; continueWork:boolean; permissions: { instructionCwd: string; review: boolean; checkCommands: string[] | undefined; }; }>}
 * Commands and the launch permissions needed to rerun them.
 */
export async function invocationChecks(
  job,
  { project, workspace, detected },
  all
) {
  const gate = job.mode === 'rw' && job.kind === 'agent' && !isIntegration(job);
  const grok = job.provider === 'grok' && detected.via === 'cli';
  /** @type {ReturnType<typeof landPolicy.parse>['checks']} */
  let checks = [];
  if (gate || grok) {
    const defaults = {
      ...all.mergeQueue,
      .../** @type {object} */ (project.providerOverrides.land),
    };
    const policy = {
      ...defaults,
      .../** @type {object} */ (project.providerOverrides.mergeQueue),
    };
    checks = landPolicy.parse(policy).checks;
  }
  const expected = requestedBranch(job.baseRef ?? project.defaultBranch ?? '');
  if (!workspace.checkedOutBase || workspace.checkedOutBase !== expected) {
    job.jobChecks = undefined;
  }
  const commands = gate ? (job.jobChecks ?? checks) : [];
  let checkCommands;
  if (grok) {
    const policy = effectivePolicy(all.gitPolicy, project.providerOverrides);
    checkCommands = await grokChecks(workspace.cwd, [
      ...checks,
      ...commands,
      ...policy.landing.checks,
    ]);
  }
  return {
    commands,
    continueWork: gate && workspace.isGit,
    permissions: {
      instructionCwd: workspace.cwd,
      review: job.kind === 'review',
      checkCommands,
    },
  };
}
