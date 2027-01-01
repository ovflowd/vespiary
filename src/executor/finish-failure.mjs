import { scrubText } from '#core/scrub.mjs';
import { accountHome } from '#providers/accounts.mjs';
import { adapterFallback } from '#providers/acp/record.mjs';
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
import { ranOutOfRoom } from './disk-room.mjs';
import { exitKind } from './failure-kind.mjs';
import { describeFailure, failureLog, timedOut } from './failure.mjs';
import { causedExit, wrapperOom } from './resource-events.mjs';
import { bestEffort } from './runtime.mjs';
import { alert } from './save-branch.mjs';
import { settle } from './settle.mjs';

/** @import { UsageLimit } from '#providers/types.d.ts' */
/** @import { JobFailure } from '#services/types.d.ts' */
/** @import { ExecutorRuntime, JobStatus, TrackedJob } from './types.d.ts' */

const SIGNED_OUT = 'the account is signed out: ';

/** Reasons that another attempt cannot change. */
const SET_UP_WRONG = new Set(['provider-config', 'spawn-error']);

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

  // A CLI that cannot write its login says the same.
  return refusal.signedOut && !ranOutOfRoom(item);
};

/**
 * Whether a full disk ended a job, rather than a limit of its own, of its
 * provider or somebody who stopped it. A CLI without room can also look signed
 * out or refuse its model, so neither is held against them then.
 *
 * @param {TrackedJob} item - The job
 * @param {Awaited<ReturnType<typeof diagnose>>} ended - How it ended
 * @returns {Awaited<ReturnType<typeof diagnose>> & { full: boolean }} How it
 * ended, with the disk taken into account
 */
const blameDisk = (item, ended) => {
  const full =
    ranOutOfRoom(item) &&
    !item.stopping &&
    !ended.resource &&
    ended.refusal.limit === null;
  if (!full) {
    return { ...ended, full };
  }

  return {
    ...ended,
    full,
    agentFailed: false,
    refusal: { ...ended.refusal, signedOut: false, modelRejected: false },
  };
};

/**
 * What the queue is told of a job that a full disk ended: it goes back without
 * using up an attempt, on any release of the primary.
 *
 * @param {number} now - The time
 * @returns {{ kind: 'disk', retryable: true, usageLimited: { availableAt: number } }}
 * The part of the failure that says so
 */
const forFullDisk = now => ({
  kind: 'disk',
  retryable: true,
  usageLimited: { availableAt: now },
});

/**
 * What the queue is told of how a job ended.
 *
 * @param {TrackedJob} item - The job
 * @param {JobStatus | null} status - Its status
 * @param {{ ended: ReturnType<typeof blameDisk>, error: string, said: string }} failed
 * - How it ended, the failure to show and what the provider or the job said
 * @returns {JobFailure} The failure
 */
const failureReport = (item, status, { ended, error, said }) => ({
  error,
  checkRuns: status?.checkRuns,
  ...adapterFallback(status),
  gateFailureSummary: status?.gateFailureSummary,
  kind: exitKind(item, status, { resource: ended.resource, message: said }),
  modelRejected: ended.refusal.modelRejected,
  retryable:
    ended.canRetry &&
    item.stopping !== 'timeout' &&
    !SET_UP_WRONG.has(status?.reason ?? ''),
  exitCode: fitsInteger(status?.exitCode ?? null),
  memory: {
    peak: Math.max(item.memoryPeak ?? 0, status?.memoryPeak ?? 0),
    oom: ended.resource?.startsWith('ran out of memory') ?? false,
  },
  ...(ended.full && forFullDisk(ended.now)),
});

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
  const diagnosed = await diagnose(runtime, item, status);
  const ended = blameDisk(item, diagnosed);
  const { resource, output, now, unreadable, full } = ended;
  await warnUnreadable(runtime, item, unreadable);
  const { limit, signedOut, reason } = ended.refusal;
  let renewed = false;
  if (signedOut) {
    renewed = await blameSignIn(runtime, item);
  }
  const said = renewed ? reason.replace(SIGNED_OUT, LOGIN_RENEWED) : reason;
  const failure = scrubText(
    fullDisk(runtime, full) + (resource ?? said + ended.context),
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
  const report = failureReport(item, status, { ended, error: failure, said });
  const done = await settle(runtime, item, usage =>
    runtime.queue.fail(item.id, item.token, {
      ...usage,
      ...(usageLimited && { usageLimited }),
      ...report,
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

/**
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {boolean} full - Whether a full disk ended the job
 * @returns {string} What the failure starts with
 */
const fullDisk = (runtime, full) =>
  full
    ? `the disk of ${runtime.ctx.config.cluster.nodeName} is full, so the job could not finish: `
    : '';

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
