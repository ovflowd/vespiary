import { TOKEN_SIGN_IN_PROVIDERS } from './constants.mjs';

/** @import { Tone } from '../types.d.ts' */

/** States a sign-in does not leave. */
export const LOGIN_FINAL_STATES = ['done', 'failed', 'expired', 'cancelled'];

const STATE_TEXT = /** @type {Record<string, string>} */ ({
  starting: 'Starting the sign-in on the node…',
  waiting_for_user: 'Open the link and enter the code.',
  waiting_for_code:
    'Open the link, sign in, then paste the code the page shows.',
  verifying: 'Checking the sign-in…',
  done: 'Signed in.',
  failed: 'The sign-in failed.',
  expired: 'The sign-in timed out.',
  cancelled: 'The sign-in was cancelled.',
});

const STATE_TONES = /** @type {Record<string, Tone>} */ ({
  done: 'ok',
  failed: 'danger',
  expired: 'warn',
  cancelled: 'neutral',
});

/**
 * Whether a sign-in has ended.
 *
 * @param {{ state: string } | null} session - The sign-in, or none yet
 * @returns {boolean} True once it is done, failed, expired or cancelled
 */
export const loginEnded = session =>
  session !== null && LOGIN_FINAL_STATES.includes(session.state);

/**
 * What the dialog says about a sign-in: a sentence and a badge tone.
 *
 * @param {{ state: string }} session - The sign-in
 * @returns {{ text: string, tone: Tone }} The sentence and the tone
 */
export const loginStatus = session => ({
  text: STATE_TEXT[session.state] ?? session.state,
  tone: STATE_TONES[session.state] ?? 'info',
});

/**
 * Whether an account has a guided sign-in: a CLI login, or an OAuth token a
 * provider's CLI can mint.
 *
 * @param {{ authKind: string, provider: string }} account - The account
 * @returns {boolean} True when the dashboard offers "Sign in"
 */
export const canSignIn = account =>
  account.authKind === 'cli_login' ||
  (account.authKind === 'oauth_token' &&
    TOKEN_SIGN_IN_PROVIDERS.includes(account.provider));
