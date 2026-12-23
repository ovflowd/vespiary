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

import { triedLogins } from './account-lending.mjs';
import { LOGIN_RENEWED, RATE_LIMIT_NOTE_CHARS } from './constants.mjs';
import { describeFailure, failureLog } from './failure.mjs';
import { causedExit, wrapperOom } from './resource-events.mjs';
import { bestEffort } from './runtime.mjs';
import { settle } from './settle.mjs';

/** @import { UsageLimit } from '#providers/types.d.ts' */
/** @import { ExecutorRuntime, JobStatus, TrackedJob } from './types.d.ts' */

/** Job stderr can include authentication errors from unrelated tools.
 * @param {string} provider - Agent CLI
 * @param {string} output - Agent diagnostic
 */
const signInFailed = (provider, output) => {
  switch (provider) {
    case 'claude':
      return /(?:not logged in|login expired|invalid api key|oauth token (?:(?:has )?expired|(?:has been )?revoked))[ ·.:–-]+(?:(?:please )?run \/(?:login|status)|sign in again|fix external api key)\b|API Error: 401\b.*\b(?:authentication_error|invalid x-api-key|invalid authentication credentials)\b/i.test(
        output
      );
    case 'codex':
      return /\bincorrect api key provided\b.*platform\.openai\.com|\bunexpected status 401\b.*(?:api\.openai\.com|chatgpt\.com\/backend-api\/codex)|\byour access token could not be refreshed because your refresh token (?:was already used|was revoked|has expired)/i.test(
        output
      );
    case 'copilot':
      return /\b(?:not logged in to github copilot|github copilot authentication failed)\b/i.test(
        output
      );
    default:
      return false;
  }
};

/** A run's own error event, which no tool writes. A 403 can be a refused model
 * or region, so it does not prove a bad login.
 */
const REPORTED_SIGN_IN =
  /\b(?:HTTP|status|error)(?: code)?\s*[:=]?\s*401\b|\b401 unauthori[sz]ed\b|\bauthentication[ _](?:error|failed|required)\b|\b(?:invalid|incorrect) (?:x-)?api[ -]key\b|\bnot (?:logged|signed) in\b|\b(?:oauth|access|refresh) token (?:has |was |is )?(?:been )?(?:expired|revoked|invalid)\b|\byour access token could not be refreshed\b/i;

/** Claude Code's own wording, only at the start of a result: later on it can
 * quote another service.
 */
const CLAUDE_SIGN_IN =
  /^\s*(?:Failed to authenticate[.:]|(?:Login|Session) expired\b.*(?:\/login\b|\bsign in again\b)|(?:Please run \/login · )?API Error: 401\b|(?:Not logged in|Invalid API key|OAuth token (?:(?:has )?expired|(?:has been )?revoked))[ ·.:–-]+(?:(?:please )?run \/(?:login|status)|sign in again|fix external api key)\b)/i;

/**
 * @param {string|null|undefined} text - What the provider said
 * @param {RegExp} pattern - Its wording there
 */
const refusedLogin = (text, pattern) =>
  Boolean(text && !/\b403\b/.test(text) && pattern.test(text));

/**
 * What the provider's output stream said, apart from stderr. Claude Code ends a
 * refused login with a result instead of an error event.
 * @param {string} provider - Agent CLI
 * @param {JobStatus} status - Wrapper exit record
 */
const reportedSignIn = (provider, { error, isError, resultText }) =>
  refusedLogin(error, REPORTED_SIGN_IN) ||
  (provider === 'claude' &&
    isError &&
    refusedLogin(resultText, CLAUDE_SIGN_IN));

const SIGNED_OUT = 'the account is signed out: ';

/** Claude Code's stderr line about a model it cannot check while signed out. */
const MODEL_NOTE = '[claude-code:unrecognized_model]';

/**
 * What the provider said about the login, ahead of anything else it printed: a
 * CLI that is signed out can also complain about the model.
 * @param {string} provider - Agent CLI
 * @param {JobStatus} status - Wrapper exit record
 * @param {string} diagnosis - The failure as the exit describes it
 */
const signInReason = (provider, { error, resultText }, diagnosis) => {
  const result = provider === 'claude' ? resultText : null;
  const said = [error, result]
    .flatMap(text => text?.split('\n') ?? [])
    .find(
      line =>
        refusedLogin(line, REPORTED_SIGN_IN) ||
        signInFailed(provider, line) ||
        refusedLogin(line, CLAUDE_SIGN_IN)
    )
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
  const { accountId, job } = item.state;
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
            'Authentication failed'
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
  const { accountId } = item.state;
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
        })
    );
  } else if (SHORT_RATE_LIMIT_PATTERN.test(output) && !signedOut) {
    await bestEffort(
      runtime,
      { what: 'mark the account rate limited', jobId: item.id },
      () =>
        accounts.setError(
          accountId,
          `rate limited: ${scrubText(failure, RATE_LIMIT_NOTE_CHARS)}`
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
 * @param {{ diagnosis: string, output: string, now: number }} said - The
 * failure, all its output and the time
 */
const refusalOf = (provider, status, { diagnosis, output, now }) => {
  if (!status) {
    return {
      limit: null,
      signedOut: false,
      modelRejected: false,
      reason: diagnosis,
    };
  }
  const limit = usageLimitOf(output, now);
  const signedOut =
    !limit &&
    (signInFailed(provider, output) || reportedSignIn(provider, status));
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
 */
const diagnose = async (runtime, item, status) => {
  const { text: stderrTail } = await failureLog(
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
  const agentFailed =
    !gateFailed &&
    !resource &&
    status?.reason === 'exit' &&
    item.stopping === null;

  return {
    resource,
    context: events.size ? ` (unit event: ${[...events].join(', ')})` : '',
    output,
    now,
    gateFailed,
    agentFailed,
    refusal: refusalOf(item.state.job.provider, agentFailed ? status : null, {
      diagnosis,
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
 * Fails the job (retryable unless it timed out or its agent could not start),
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
  const { resource, output, now, gateFailed } = ended;
  const { limit, signedOut, modelRejected, reason } = ended.refusal;
  const oom = resource?.startsWith('ran out of memory') ?? false;
  let renewed = false;
  if (signedOut) {
    renewed = await blameSignIn(runtime, item);
  }
  const said = renewed ? reason.replace(SIGNED_OUT, LOGIN_RENEWED) : reason;
  const message = resource ?? said + ended.context;
  const failure = scrubText(message, Infinity, item.token);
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
      modelRejected,
      retryable:
        !resource &&
        item.stopping !== 'timeout' &&
        status?.reason !== 'spawn-error' &&
        !gateFailed,
      exitCode: status?.exitCode ?? null,
      memory: {
        peak: Math.max(item.memoryPeak ?? 0, status?.memoryPeak ?? 0),
        oom,
      },
      ...(usageLimited && { usageLimited }),
    })
  );
  runtime.log.warn({ jobId: item.id, error: failure }, 'job failed');

  return done;
};
