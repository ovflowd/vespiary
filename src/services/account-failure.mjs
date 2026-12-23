/** @import { AccountFailure, AccountTestResult } from './types.d.ts' */

/**
 * Prefer the adapter's decision, HTTP status or error code. Older rows and
 * CLI diagnostics may have only a message, including the account home path.
 * A 403 refuses a model, a region or a permission, not the login.
 * @param {string} text - Diagnostic
 * @param {Partial<AccountTestResult>} [result] - Provider evidence
 * @returns {AccountFailure} Recovery category
 */
export const classifyFailure = (text, { failure, status, code } = {}) => {
  if (failure) {
    return failure;
  }
  if (status === 429) {
    return 'limit';
  }
  if (status === 401) {
    return 'auth';
  }
  if (code) {
    if (/^(?:ECONN\w+|ETIMEDOUT|ENOTFOUND|EAI_AGAIN)$/i.test(code)) {
      return 'network';
    }
    if (/^ENOENT$/i.test(code)) {
      return 'cli';
    }
    if (
      /^(?:429|rate_limit(?:_error|_exceeded)?|insufficient_quota)$/i.test(code)
    ) {
      return 'limit';
    }
    if (
      /^(?:401|authentication_error|invalid_api_key|unauthorized)$/i.test(code)
    ) {
      return 'auth';
    }
  }
  if (
    /\b(?:HTTP|status)(?:\s*[:=]\s*|\s+)429\b|\brate[ -]?limit|\bquota\b|usage limit|usage exhausted|exhausted usage|limit reached|weekly limit|session limit|hit your .*limit|overloaded|too many requests|out of credits/i.test(
      text
    )
  ) {
    return 'limit';
  }
  if (
    /not installed|\benoent\b|command not found|missing cli|cli not found|cli is missing|executable not found/i.test(
      text
    )
  ) {
    return 'cli';
  }
  if (
    /network|timeout|timed out|could not reach|fetch failed|\b(?:econn\w+|enotfound|etimedout|eai_again)\b|connectivity|connection (?:refused|failed|reset by peer)|offline/i.test(
      text
    )
  ) {
    return 'network';
  }
  if (
    !/\b403\b/.test([status, code, text].join(' ')) &&
    /\b(?:HTTP|status)(?:\s*[:=]\s*|\s+)401\b|unauthori[sz]ed|not logged in|not signed in|sign[ -]in (?:expired|required)|authentication (?:failed|required)|invalid credentials|login required|please log in|unauthenticated|invalid (?:api )?key|key rejected|credential rejected|no credential|oauth token|(?:expired|invalid) (?:token|credentials?)|(?:token|credentials?|session) (?:has )?expired/i.test(
      text
    )
  ) {
    return 'auth';
  }
  return 'other';
};
