import { scrubText } from '#core/scrub.mjs';
import { accountHome } from '#providers/accounts.mjs';
import {
  MODEL_REJECTION,
  cooldownUntil,
  SHORT_RATE_LIMIT_PATTERN,
  usageLimitOf,
} from '#providers/limits.mjs';
import { blameLogin } from '#providers/login-files.mjs';
import { getProvider } from '#providers/registry.mjs';
import { namesRefusal, refusedSignIn } from '#providers/sign-in-refusal.mjs';
import { fitsInteger } from '#store/sql.mjs';

import { triedLogins } from './account-lending.mjs';
import { LOGIN_RENEWED, RATE_LIMIT_NOTE_CHARS } from './constants.mjs';
import { exitKind } from './failure-kind.mjs';
import { describeFailure, failureLog, timedOut } from './failure.mjs';
import { causedExit, wrapperOom } from './resource-events.mjs';
import { bestEffort } from './runtime.mjs';
import { alert } from './save-branch.mjs';
import { settle } from './settle.mjs';

/** @import { UsageLimit } from '#providers/types.d.ts' */
/** @import { ExecutorRuntime, JobStatus, TrackedJob } from './types.d.ts' */

const SIGNED_OUT = 'the account is signed out: ';

/** Claude Code's stderr line about a model it cannot check while signed out. */
const MODEL_NOTE = '[claude-code:unrecognized_model]';

/**
 * What the provider said about the login, ahead of anything else it printed: a
 * CLI that is signed out can also complain about the model.
 * @param {string} provider - Agent CLI
 * @param {JobStatus} status - Wrapper exit record
 * @param {string} diagnosis - The failure as the exit describes it
 * @returns {string}
 * A user-facing reason that keeps useful diagnostics from the rest of the output.
 */
const signInReason = (provider, { error, resultText }, diagnosis) => {
  const result = provider === 'claude' ? resultText : null;
  const said = [error, result]
    .flatMap(text => text?.split('\n') ?? [])
    .find(line => namesRefusal(provider, line))
    ?.trim()
    .slice(0, RATE_LIMIT_NOTE_CHARS);
  const rest = diagnosis
    .split('\n')
    .map(line => line.split(MODEL_NOTE, 1)[0].replace(/[:\s]+$/u, ''))
    .filter(Boolean)
    .join('\n');
  const reason = said && !rest.includes(said) ? `${said}: ` : '';
  return `${SIGNED_OUT}${reason}${rest}`;
};

/**
 * Marks the account of a job whose login was refused signed out, unless its
 * login was renewed meanwhile.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @returns {Promise<boolean>} Whether it was renewed
 */
const blameSignIn = async (runtime, item) => {
  const { accountId, accountKey, job } = item.state;
  if (!accountId) {
    return false;
  }

  return blameLogin(
    accountHome(runtime.paths.home, accountId),
    { adapter: getProvider(job.provider), tried: triedLogins(item) },
    () =>
      bestEffort(
        runtime,
        { what: 'mark the account signed out', jobId: item.id },
        () =>
          runtime.ctx.services.accounts.setError(
            accountId,
            'Authentication failed',
            { held: accountKey }
          )
      )
  );
};

/**
 * Requeue without spending an attempt only when a provider limit or sign-in
 * failure prevents this account from running the job.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {{ failure: string, output: string, signedOut: boolean, limit: UsageLimit | null, now: number }}
 * failed - Why it failed, the output that said so, whether the provider
 * refused the login, the usage limit if it was one, and the time
 * @returns {Promise<{availableAt:number}|undefined>} When to retry on another account
 */
const coolAccount = async (
  runtime,
  item,
  { failure, output, signedOut, limit, now }
) => {
  const { accountId, accountKey: held } = item.state;
  if (!accountId) {
    return limit ? { availableAt: cooldownUntil(limit, now) } : undefined;
  }

  const { accounts } = runtime.ctx.services;
  if (limit) {
    await bestEffort(
      runtime,
      { what: 'mark the account usage limited', jobId: item.id },
      () =>
        accounts.setCooldown(accountId, {
          until: cooldownUntil(limit, now),
          error: `usage limit: ${scrubText(limit.text, RATE_LIMIT_NOTE_CHARS, item.token)}`,
          held,
        })
    );
  } else if (SHORT_RATE_LIMIT_PATTERN.test(output) && !signedOut) {
    await bestEffort(
      runtime,
      { what: 'mark the account rate limited', jobId: item.id },
      () =>
        accounts.setError(
          accountId,
          `rate limited: ${scrubText(failure, RATE_LIMIT_NOTE_CHARS)}`,
          { held }
        )
    );
  } else if (!signedOut) {
    return undefined;
  }
  return { availableAt: now };
};

/**
 * Attribute a failed command to a verified unit resource event.
 * @param {TrackedJob} item - Local attempt
 * @param {JobStatus|null} status - Wrapper exit record
 * @param {Set<string>} events - Resource counters observed during this run
 * @param {string} stderrTail - Last agent output
 * @returns {Promise<string | null | undefined>}
 * Null when exit evidence cannot be attributed to a resource event.
 */
const diagnoseResource = async (item, status, events, stderrTail) => {
  if (!item.stopping && !status) {
    const killed = await wrapperOom(item);
    if (killed) {
      return 'ran out of memory';
    }
  }
  return item.stopping
    ? null
    : [...events].find(
        event =>
          causedExit(event, status, stderrTail) ||
          (event.startsWith('ran out of memory') &&
            status &&
            status.reason === 'exit' &&
            (status.exitCode !== 0 || status.isError))
      );
};

/**
 * What the provider refused a finished agent for. A CLI that is signed out can
 * blame the model too, so the login comes first.
 * @param {string} provider - Agent CLI
 * @param {JobStatus | null} status - Wrapper exit record, or null when the
 * agent is not what failed
 * @param {{ diagnosis: string, stderr: string, output: string, now: number }} said
 * - The failure, the agent's diagnostics, both together and the time
 * @returns {{ limit: UsageLimit | null; signedOut: boolean; modelRejected: boolean; reason: string; }}
 * The refusal flags and the diagnosis to show to the user.
 */
const refusalOf = (provider, status, { diagnosis, stderr, output, now }) => {
  if (!status) {
    return {
      limit: null,
      signedOut: false,
      modelRejected: false,
      reason: diagnosis,
    };
  }
  const limit = usageLimitOf(output, now);
  const signedOut = !limit && refusedSignIn(provider, { ...status, stderr });
  return {
    limit,
    signedOut,
    modelRejected: !signedOut && MODEL_REJECTION.test(output),
    reason: signedOut ? signInReason(provider, status, diagnosis) : diagnosis,
  };
};

/**
 * How a job that did not succeed ended, and what its provider refused.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {JobStatus | null} status - Its status, or null when the wrapper died
 * without one
 * @returns {Promise<{ resource: string | null | undefined; unreadable: string | undefined; context: string; output: string; now: number; canRetry: boolean; agentFailed: boolean; refusal: { limit: UsageLimit | null; signedOut: boolean; modelRejected: boolean; reason: string; }; }>}
 * The failure evidence and whether the attempt can be retried.
 */
const diagnose = async (runtime, item, status) => {
  const { text: stderrTail, unreadable } = await failureLog(
    runtime.paths.job(item.id),
    status
  );
  const events = new Set(
    [status?.resourceError, item.resourceError].flatMap(
      value => value?.split(', ') ?? []
    )
  );
  const resource = await diagnoseResource(item, status, events, stderrTail);
  const diagnosis = describeFailure(item, status, stderrTail);
  const output = `${diagnosis}\n${stderrTail}`;
  const now = runtime.ctx.clock.now();
  const gateFailed = status?.error?.startsWith('blocked: gate failing');
  const canRetry = !gateFailed && !resource;
  const agentFailed =
    canRetry && status?.reason === 'exit' && item.stopping === null;

  return {
    resource,
    unreadable,
    context: events.size ? ` (unit event: ${[...events].join(', ')})` : '',
    output,
    now,
    canRetry,
    agentFailed,
    refusal: refusalOf(item.state.job.provider, agentFailed ? status : null, {
      diagnosis,
      stderr: stderrTail,
      output,
      now,
    }),
  };
};

/**
 * Whether a job that did not succeed ended because its provider refused its
 * login.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {JobStatus | null} status - Its status
 * @returns {Promise<boolean>} True when it was signed out
 */
export const wasSignedOut = async (runtime, item, status) => {
  const { refusal } = await diagnose(runtime, item, status);

  return refusal.signedOut;
};

/**
 * Fails the job, skipping retries for permanent failures and timeouts,
 * cooling its account down after a rate or usage limit. A usage limit is the
 * account's, not the job's: the job goes back to the queue without using up an
 * attempt, and waits there while no account of its provider is free.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {JobStatus | null} status - Its status, or null when the wrapper died
 * without one
 * @returns {Promise<boolean>} Whether the failure was recorded (false: the next
 * start does it)
 */
export const fail = async (runtime, item, status) => {
  const ended = await diagnose(runtime, item, status);
  const { resource, output, now, canRetry, unreadable } = ended;
  await warnUnreadable(runtime, item, unreadable);
  const { limit, signedOut, modelRejected, reason } = ended.refusal;
  const oom = resource?.startsWith('ran out of memory') ?? false;
  let renewed = false;
  if (signedOut) {
    renewed = await blameSignIn(runtime, item);
  }
  const said = renewed ? reason.replace(SIGNED_OUT, LOGIN_RENEWED) : reason;
  const failure = scrubText(
    resource ?? said + ended.context,
    Infinity,
    item.token
  );
  /** @type {Awaited<ReturnType<typeof coolAccount>>} */
  let usageLimited;
  if (ended.agentFailed) {
    usageLimited = await coolAccount(runtime, item, {
      failure,
      output,
      signedOut,
      limit,
      now,
    });
  }
  const done = await settle(runtime, item, usage =>
    runtime.queue.fail(item.id, item.token, {
      ...usage,
      error: failure,
      checkRuns: status?.checkRuns,
      gateFailureSummary: status?.gateFailureSummary,
      kind: exitKind(item, status, { resource, message: said }),
      modelRejected,
      retryable:
        canRetry &&
        item.stopping !== 'timeout' &&
        status?.reason !== 'provider-config' &&
        status?.reason !== 'spawn-error',
      exitCode: fitsInteger(status?.exitCode ?? null),
      memory: {
        peak: Math.max(item.memoryPeak ?? 0, status?.memoryPeak ?? 0),
        oom,
      },
      ...(usageLimited && { usageLimited }),
    })
  );
  runtime.log.warn(
    {
      jobId: item.id,
      error: failure,
      gateFailureSummary: status?.gateFailureSummary,
    },
    'job failed'
  );

  return done;
};

/** Report a job file that could not be trusted.
 * @param {ExecutorRuntime} runtime - Executor
 * @param {TrackedJob} item - Failed job
 * @param {string|undefined|null} unreadable - Affected file */
async function warnUnreadable(runtime, item, unreadable) {
  if (unreadable) {
    await alert(
      runtime,
      item.id,
      `Job ${item.id}: Vespiary cannot read its ${unreadable} on ${runtime.ctx.config.cluster.nodeName}. A program there, such as another job, may have changed it. The job counts as failed, without what that log says.`,
      'security'
    );
  }
}

/** Keep interrupted edits without changing how the queue settles the attempt.
 * @param {ExecutorRuntime} runtime - Worker
 * @param {TrackedJob} item - Stopped job
 * @param {JobStatus|null} status - Wrapper result */
export async function keepStopped(runtime, item, status) {
  const { workspace, job } = item.state;
  const { project } = job;
  if (
    workspace &&
    project &&
    (item.stopping === 'lost' ||
      item.stopping === 'cancelled' ||
      timedOut(item, status) ||
      item.endedByRestart)
  ) {
    await bestEffort(
      runtime,
      { what: 'save unfinished work', jobId: item.id },
      () => runtime.workspaces.saveUnfinished(workspace, job, project)
    );
  }
}
