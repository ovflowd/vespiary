import { signal } from '@preact/signals';
import {
  startAuthentication,
  startRegistration,
  WebAuthnError,
} from '@simplewebauthn/browser';

import { api, ApiError } from './api.mjs';
import { clearReplyDrafts } from './draft-store.mjs';
import { stopPushOrWarn } from './push.mjs';
import { clearRequestDrafts, setRequestDraftOwner } from './request-drafts.mjs';
import { clearRequestReplyDrafts } from './request-reply-drafts.mjs';

/**
 * @import {
 *   AuthState,
 *   PasskeyInput,
 *   PasskeyScope,
 *   RegisteredPasskey,
 * } from '../types.d.ts'
 */

/**
 * An IPv4 address or a (bracketed) IPv6 address, where WebAuthn refuses to run.
 */
const IP_ADDRESS = /^\d{1,3}(\.\d{1,3}){3}$|^\[?[0-9a-f]*:[0-9a-f:.]*\]?$/i;

/**
 * How each WebAuthnError code reads; codes not listed show the library's
 * message.
 */
const WEBAUTHN_MESSAGES = /** @type {Record<string, string>} */ ({
  ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED:
    'This device already holds a passkey for this dashboard.',
  ERROR_CEREMONY_ABORTED: 'The passkey prompt was cancelled.',
  ERROR_INVALID_DOMAIN:
    'This address cannot use passkeys. Check dashboard.rpId and dashboard.origins in Settings.',
  ERROR_INVALID_RP_ID:
    'This address cannot use passkeys. Check dashboard.rpId and dashboard.origins in Settings.',
  ERROR_AUTHENTICATOR_MISSING_DISCOVERABLE_CREDENTIAL_SUPPORT:
    'This authenticator cannot store a passkey with a PIN or biometric check. Try another one.',
  ERROR_AUTHENTICATOR_MISSING_USER_VERIFICATION_SUPPORT:
    'This authenticator cannot store a passkey with a PIN or biometric check. Try another one.',
});

/** User-agent patterns and the device name each suggests, first match wins. */
const DEVICES = /** @type {const} */ ([
  [/iPhone/, 'iPhone'],
  [/iPad/, 'iPad'],
  [/Android/, 'Android phone'],
  [/Mac OS X/, 'Mac'],
  [/Windows/, 'Windows PC'],
  [/Linux/, 'Linux PC'],
]);

/**
 * A sensible default name for the passkey being created on this device.
 *
 * @returns {string} e.g. `iPhone`, or `this device`
 */
export const deviceLabel = () =>
  DEVICES.find(([pattern]) => pattern.test(navigator.userAgent))?.[1] ??
  'this device';

/** null until the first answer from /auth/state. */
export const authState = signal(/** @type {AuthState | null} */ (null));
/** Why /auth/state did not answer, until it does. */
export const authError = signal(/** @type {Error | null} */ (null));

/**
 * Fetches who is signed in into `authState`; a failure lands in `authError`.
 *
 * @returns {Promise<AuthState | null>} The new state, or null when the daemon
 * did not answer
 */
export const refreshAuth = async () => {
  try {
    /** @type {AuthState} */
    const state = await api.get('/auth/state');
    setRequestDraftOwner(
      state.authenticated ? (state.user?.person?.id ?? null) : undefined
    );
    authState.value = state;
    authError.value = null;

    return state;
  } catch (error) {
    authError.value = /** @type {Error} */ (error);
    return null;
  }
};

/**
 * Explains why WebAuthn cannot run here, or null when it can.
 *
 * @param {PasskeyScope} [scope] - The browser globals to inspect
 * @returns {string | null} A human explanation, or null
 */
export const passkeySupportProblem = (scope = window) => {
  const { location } = scope;
  const port = location.port ? `:${location.port}` : '';
  if (!scope.isSecureContext) {
    return `Passkeys need HTTPS or localhost. Open the dashboard through an SSH tunnel (http://localhost${port}), Tailscale Serve, a reverse proxy with TLS, or an ingress.`;
  }

  if (IP_ADDRESS.test(location.hostname)) {
    return `Passkeys do not work on an IP address. Open ${location.protocol}//localhost${port} instead.`;
  }

  if (typeof scope.PublicKeyCredential === 'undefined') {
    return 'This browser does not support passkeys (WebAuthn).';
  }

  return null;
};

/**
 * Human wording for the ways a passkey prompt can fail.
 *
 * @param {unknown} error - What the ceremony threw
 * @returns {string} A message for the user
 */
export const describePasskeyError = error => {
  if (error instanceof ApiError) {
    return error.message;
  }

  // What cancelling the browser's window throws, also inside the library's
  // own error, whose message is only a link to the specification.
  if (error instanceof Error && error.name === 'NotAllowedError') {
    return 'The passkey prompt was cancelled or timed out.';
  }

  if (error instanceof WebAuthnError) {
    return WEBAUTHN_MESSAGES[error.code] ?? error.message;
  }

  return error instanceof Error ? error.message : String(error);
};

/**
 * Registers a passkey. Exactly one of `setupCode`, `invite` or a signed-in
 * session authorizes it.
 *
 * @param {PasskeyInput} input - Label and what authorizes the registration
 * @returns {Promise<RegisteredPasskey>} The new passkey and whether it signed
 * this browser in
 */
export const registerPasskey = async input => {
  /** @type {{ ceremonyId: string, options: any }} */
  const begun = await api.post('/auth/register/options', input);
  const response = await startRegistration({ optionsJSON: begun.options });
  /** @type {RegisteredPasskey} */
  const result = await api.post('/auth/register/verify', {
    ceremonyId: begun.ceremonyId,
    response,
  });
  await refreshAuth();

  return result;
};

/**
 * Asks the browser for a passkey and has the server check it.
 *
 * @param {boolean} confirm - Whether it confirms in this session instead of
 * starting another
 * @returns {Promise<void>}
 */
const usePasskey = async confirm => {
  // Left out of a sign-in: a member still on an older version refuses it.
  const extra = confirm ? { confirm } : {};
  /** @type {{ ceremonyId: string, options: any }} */
  const begun = await api.post('/auth/login/options', extra);
  const response = await startAuthentication({ optionsJSON: begun.options });
  await api.post('/auth/login/verify', {
    ceremonyId: begun.ceremonyId,
    response,
    ...extra,
  });
};

/**
 * Signs in with a passkey of this dashboard.
 *
 * @returns {Promise<void>}
 */
export const signIn = async () => {
  await usePasskey(false);
  await refreshAuth();
};

/**
 * Confirms with a passkey of the person signed in, who stays signed in.
 * Meanwhile it may have ended: the dashboard then goes to its sign-in.
 *
 * @returns {Promise<void>}
 */
export const confirmPasskey = async () => {
  try {
    await usePasskey(true);
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      await refreshAuth();
    }

    throw error;
  }
};

/**
 * Ends this browser's session.
 *
 * @returns {Promise<void>}
 */
export const signOut = async () => {
  await stopPushOrWarn();
  await api.post('/auth/logout', {});
  await endSession();
};

/** Clear local data after an intentional session revocation. */
export const endSession = async () => {
  const user = authState.peek()?.user;
  clearReplyDrafts(user?.person?.id ?? user?.actor ?? 'session');
  clearRequestDrafts();
  clearRequestReplyDrafts();
  authState.value = null;
  await refreshAuth();
};
