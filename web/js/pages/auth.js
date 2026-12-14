import { useEffect, useState } from "preact/hooks";

import { Icon } from "../components/icons.js";
import { ErrorNotice, Loading, TextField } from "../components/ui.js";
import { api } from "../lib/api.js";
import { html } from "../lib/html.js";
import { navigate } from "../lib/router.js";
import { authState, describePasskeyError, passkeySupportProblem, registerPasskey, signIn } from "../lib/session.js";

/** A sensible default name for the passkey being created on this device. */
function deviceLabel() {
  const agent = navigator.userAgent;
  if (/iPhone/.test(agent)) return "iPhone";
  if (/iPad/.test(agent)) return "iPad";
  if (/Android/.test(agent)) return "Android phone";
  if (/Mac OS X/.test(agent)) return "Mac";
  if (/Windows/.test(agent)) return "Windows PC";
  if (/Linux/.test(agent)) return "Linux PC";
  return "this device";
}

/**
 * @param {{ title: string, children: any }} props
 */
function AuthCard({ title, children }) {
  const instance = authState.value?.instance.name;
  useEffect(() => {
    document.title = `${title} · Vespiary`;
  }, [title]);
  return html`<main class="auth-page" id="main">
    <section class="card auth-card" aria-labelledby="auth-title">
      <span class="brand"
        ><img
          src="/ui/favicon.svg"
          alt=""
        />Vespiary${instance && instance !== "vespiary" ? html` <small>${instance}</small>` : null}</span
      >
      <h1 id="auth-title">${title}</h1>
      ${children}
    </section>
  </main>`;
}

function SupportNotice() {
  const problem = passkeySupportProblem();
  return problem
    ? html`<div class="notice warn" role="alert">
        <strong>Passkeys are unavailable here</strong>
        <p>${problem}</p>
      </div>`
    : null;
}

export function LoginPage() {
  const [error, setError] = useState(/** @type {string | null} */ (null));
  const [busy, setBusy] = useState(false);
  const unsupported = passkeySupportProblem() !== null;

  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      await signIn();
    } catch (caught) {
      setError(describePasskeyError(caught));
    } finally {
      setBusy(false);
    }
  };

  return html`<${AuthCard} title="Sign in">
    <p class="muted">
      This dashboard uses passkeys only: no passwords. Use the passkey you registered on this or another device.
    </p>
    <${SupportNotice} />
    ${error ? html`<div class="notice danger" role="alert"><p>${error}</p></div>` : null}
    <button
      type="button"
      class="primary"
      onClick=${start}
      disabled=${busy || unsupported}
      aria-busy=${busy ? "true" : undefined}
    >
      ${busy ? html`<span class="spinner" aria-hidden="true"></span>` : html`<${Icon} name="key" />`} Sign in with a
      passkey
    </button>
    <details>
      <summary>No passkey for this dashboard?</summary>
      <p class="small">
        Ask an admin for an invite link (Security → Invites), or create one on the server with
        <code>vespiary auth invite --label "my laptop"</code>.
      </p>
    </details>
  <//>`;
}

/**
 * First run: proves possession of the setup code and registers the first passkey, which closes setup.
 */
export function FirstPasskeyPage() {
  const [code, setCode] = useState("");
  const [label, setLabel] = useState(deviceLabel());
  const [error, setError] = useState(/** @type {string | null} */ (null));
  const [busy, setBusy] = useState(false);
  const unsupported = passkeySupportProblem() !== null;

  /** @param {SubmitEvent} event */
  const submit = async (event) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.post("/auth/setup/check", { code });
      await registerPasskey({ setupCode: code, label: label.trim() || deviceLabel() });
      navigate("/setup/providers");
    } catch (caught) {
      setError(describePasskeyError(caught));
    } finally {
      setBusy(false);
    }
  };

  return html`<${AuthCard} title="Welcome to Vespiary">
    <p>
      Let's secure the dashboard first. You'll create a <strong>passkey</strong> (Touch ID, Windows Hello, a phone or a
      security key): it is the only way to sign in here.
    </p>
    <${SupportNotice} />
    <form class="form" onSubmit=${submit}>
      <${TextField}
        label="Setup code"
        value=${code}
        onInput=${setCode}
        required=${true}
        autocomplete="one-time-code"
        placeholder="ABCD-EFGH"
        mono=${true}
        hint=${html`Printed once in the daemon log at startup. Get a fresh one with <code>vespiary setup-code</code>. It is valid for 30 minutes.`}
      />
      <${TextField}
        label="Name for this passkey"
        value=${label}
        onInput=${setLabel}
        hint="So you can tell your passkeys apart later, e.g. “work laptop”."
      />
      ${error ? html`<div class="notice danger" role="alert"><p>${error}</p></div>` : null}
      <button
        type="submit"
        class="primary"
        disabled=${busy || unsupported || !code.trim()}
        aria-busy=${busy ? "true" : undefined}
      >
        ${busy ? html`<span class="spinner" aria-hidden="true"></span>` : html`<${Icon} name="key" />`} Create passkey
        and continue
      </button>
    </form>
  <//>`;
}

/**
 * One-time invite link: `#/invite/<code>` registers another passkey without being signed in.
 * @param {{ code: string }} props
 */
export function InvitePage({ code }) {
  const [invite, setInvite] = useState(/** @type {{ label: string, expiresAt: number } | null} */ (null));
  const [checkError, setCheckError] = useState(/** @type {Error | null} */ (null));
  const [label, setLabel] = useState("");
  const [error, setError] = useState(/** @type {string | null} */ (null));
  const [busy, setBusy] = useState(false);
  const unsupported = passkeySupportProblem() !== null;

  useEffect(() => {
    const check = async () => {
      try {
        const checked = /** @type {{ label: string, expiresAt: number }} */ (
          await api.post("/auth/invites/check", { code })
        );
        setInvite(checked);
        setLabel(checked.label);
      } catch (caught) {
        setCheckError(/** @type {Error} */ (caught));
      }
    };
    void check();
  }, [code]);

  /** @param {SubmitEvent} event */
  const submit = async (event) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await registerPasskey({ invite: code, label: label.trim() || undefined });
      navigate("/", { replace: true });
    } catch (caught) {
      setError(describePasskeyError(caught));
    } finally {
      setBusy(false);
    }
  };

  return html`<${AuthCard} title="Add a passkey">
    ${
      checkError
        ? html`<${ErrorNotice} error=${checkError} title="This invite cannot be used" />
            <a class="button" href="#/">Go to sign in</a>`
        : !invite
          ? html`<${Loading} label="Checking the invite…" />`
          : html`<p>
                You were invited to add a passkey to this dashboard. Valid until
                ${new Date(invite.expiresAt).toLocaleString()}; it works once.
              </p>
              <${SupportNotice} />
              <form class="form" onSubmit=${submit}>
                <${TextField} label="Name for this passkey" value=${label} onInput=${setLabel} />
                ${error ? html`<div class="notice danger" role="alert"><p>${error}</p></div>` : null}
                <button
                  type="submit"
                  class="primary"
                  disabled=${busy || unsupported}
                  aria-busy=${busy ? "true" : undefined}
                >
                  ${busy ? html`<span class="spinner" aria-hidden="true"></span>` : html`<${Icon} name="key" />`} Create
                  passkey
                </button>
              </form>`
    }
  <//>`;
}

/**
 * @param {{ error: Error, retry: () => void }} props
 */
export function UnreachablePage({ error, retry }) {
  return html`<${AuthCard} title="Cannot reach Vespiary">
    <${ErrorNotice} error=${error} retry=${retry} title="The daemon did not answer" />
  <//>`;
}
