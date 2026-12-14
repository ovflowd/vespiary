import { signal } from "@preact/signals";
import { startAuthentication, startRegistration, WebAuthnError } from "@simplewebauthn/browser";

import { api, ApiError } from "./api.js";

/**
 * @typedef {object} AuthState
 * @property {{ completed: boolean, codeActive: boolean }} setup
 * @property {boolean} authenticated
 * @property {{ actor: string, via: string, role: string, credentialId: string | null } | null} user
 * @property {{ expiresAt: number } | null} session
 * @property {{ name: string, rpName: string }} instance
 */

/** null until the first answer from /auth/state. */
export const authState = signal(/** @type {AuthState | null} */ (null));
export const authError = signal(/** @type {Error | null} */ (null));

export async function refreshAuth() {
  try {
    /** @type {AuthState} */
    const state = await api.get("/auth/state");
    authState.value = state;
    authError.value = null;
    return state;
  } catch (error) {
    authError.value = /** @type {Error} */ (error);
    return null;
  }
}

/**
 * Explains why WebAuthn cannot run here, or null when it can.
 * @param {{ isSecureContext: boolean, location: Pick<Location, "hostname" | "port" | "protocol">,
 *   PublicKeyCredential?: unknown }} [scope]
 * @returns {string | null}
 */
export function passkeySupportProblem(scope = window) {
  const { location } = scope;
  const port = location.port ? `:${location.port}` : "";
  if (!scope.isSecureContext) {
    return `Passkeys need HTTPS or localhost. Open the dashboard through an SSH tunnel (http://localhost${port}), Tailscale Serve, a reverse proxy with TLS, or an ingress.`;
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$|^\[?[0-9a-f]*:[0-9a-f:.]*\]?$/i.test(location.hostname)) {
    return `Passkeys do not work on an IP address. Open ${location.protocol}//localhost${port} instead.`;
  }
  if (typeof scope.PublicKeyCredential === "undefined") {
    return "This browser does not support passkeys (WebAuthn).";
  }
  return null;
}

/**
 * Human wording for the ways a passkey prompt can fail.
 * @param {unknown} error
 */
export function describePasskeyError(error) {
  if (error instanceof ApiError) return error.message;
  if (error instanceof WebAuthnError) {
    switch (error.code) {
      case "ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED":
        return "This device already holds a passkey for this dashboard.";
      case "ERROR_CEREMONY_ABORTED":
        return "The passkey prompt was cancelled.";
      case "ERROR_INVALID_DOMAIN":
      case "ERROR_INVALID_RP_ID":
        return "This address cannot use passkeys. Check dashboard.rpId and dashboard.origins in Settings.";
      case "ERROR_AUTHENTICATOR_MISSING_DISCOVERABLE_CREDENTIAL_SUPPORT":
      case "ERROR_AUTHENTICATOR_MISSING_USER_VERIFICATION_SUPPORT":
        return "This authenticator cannot store a passkey with a PIN or biometric check. Try another one.";
      default:
        return error.message;
    }
  }
  if (error instanceof DOMException && error.name === "NotAllowedError") {
    return "The passkey prompt was cancelled or timed out.";
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * Registers a passkey. Exactly one of `setupCode`, `invite` or a signed-in session authorizes it.
 * @param {{ label?: string, setupCode?: string, invite?: string }} input
 * @returns {Promise<{ passkey: { id: string, label: string }, signedIn: boolean }>}
 */
export async function registerPasskey(input) {
  /** @type {{ ceremonyId: string, options: any }} */
  const begun = await api.post("/auth/register/options", input);
  const response = await startRegistration({ optionsJSON: begun.options });
  const result = await api.post("/auth/register/verify", { ceremonyId: begun.ceremonyId, response });
  await refreshAuth();
  return /** @type {{ passkey: { id: string, label: string }, signedIn: boolean }} */ (result);
}

export async function signIn() {
  /** @type {{ ceremonyId: string, options: any }} */
  const begun = await api.post("/auth/login/options", {});
  const response = await startAuthentication({ optionsJSON: begun.options });
  await api.post("/auth/login/verify", { ceremonyId: begun.ceremonyId, response });
  await refreshAuth();
}

export async function signOut() {
  await api.post("/auth/logout", {});
  await refreshAuth();
}
