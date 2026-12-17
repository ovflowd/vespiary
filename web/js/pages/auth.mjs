import { useEffect, useState } from 'preact/hooks';

import { SubmitButton } from '../components/buttons.mjs';
import { TextField } from '../components/fields.mjs';
import { Icon } from '../components/icons.mjs';
import { Notice } from '../components/notice.mjs';
import { ErrorNotice, FormError, Loading, Spinner } from '../components/ui.mjs';
import { api } from '../lib/api.mjs';
import { useSubmit } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { navigate } from '../lib/router.mjs';
import {
  authState,
  describePasskeyError,
  passkeySupportProblem,
  registerPasskey,
  signIn,
} from '../lib/session.mjs';

/** @import { Markup } from '../types.d.ts' */

/** @typedef {{ label: string, expiresAt: number }} Invite */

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
const deviceLabel = () =>
  DEVICES.find(([pattern]) => pattern.test(navigator.userAgent))?.[1] ??
  'this device';

/**
 * The passkey icon of the auth buttons, shown while idle.
 *
 * @returns {Markup} The icon
 */
const keyIcon = () => html`<${Icon} name="key" />`;

/**
 * The card every signed-out page is laid out in; also sets the document title.
 *
 * @param {{ title: string, children: Markup }} props - Heading and content
 * @returns {Markup} The page
 */
const AuthCard = ({ title, children }) => {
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
        />Vespiary${instance && instance !== 'vespiary' ? html` <small>${instance}</small>` : null}</span
      >
      <h1 id="auth-title">${title}</h1>
      ${children}
    </section>
  </main>`;
};

/**
 * Why this browser cannot use passkeys, if it cannot.
 *
 * @returns {Markup} A warning, or nothing
 */
const SupportNotice = () => {
  const problem = passkeySupportProblem();

  return problem
    ? html`<${Notice}
        tone="warn"
        role="alert"
        title="Passkeys are unavailable here"
      >
        <p>${problem}</p>
      <//>`
    : null;
};

/**
 * Sign-in with a passkey.
 *
 * @returns {Markup} The page
 */
export const LoginPage = () => {
  const [error, setError] = useState(/** @type {string | null} */ (null));
  const [busy, setBusy] = useState(false);
  const unsupported = passkeySupportProblem() !== null;

  /** Asks the browser for a passkey and signs in with it. */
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
      This dashboard uses passkeys only: no passwords. Use the passkey you
      registered on this or another device.
    </p>
    <${SupportNotice} />
    <${FormError} message=${error} />
    <button
      type="button"
      class="primary"
      onClick=${start}
      disabled=${busy || unsupported}
      aria-busy=${busy ? 'true' : undefined}
    >
      ${busy ? html`<${Spinner} />` : keyIcon()} Sign in with a passkey
    </button>
    <details>
      <summary>No passkey for this dashboard?</summary>
      <p class="small">
        Ask an admin for an invite link (Security → Invites), or create one on
        the server with
        <code>vespiary auth invite --label "my laptop"</code>.
      </p>
    </details>
  <//>`;
};

/**
 * First run: proves possession of the setup code and registers the first
 * passkey, which closes setup.
 *
 * @returns {Markup} The page
 */
export const FirstPasskeyPage = () => {
  const [code, setCode] = useState('');
  const [label, setLabel] = useState(deviceLabel);
  const unsupported = passkeySupportProblem() !== null;

  const form = useSubmit(
    async () => {
      await api.post('/auth/setup/check', { code });
      await registerPasskey({
        setupCode: code,
        label: label.trim() || deviceLabel(),
      });
      navigate('/setup/providers');
    },
    { describe: describePasskeyError }
  );

  return html`<${AuthCard} title="Welcome to Vespiary">
    <p>
      Let's secure the dashboard first. You'll create a
      <strong>passkey</strong> (Touch ID, Windows Hello, a phone or a security
      key): it is the only way to sign in here.
    </p>
    <${SupportNotice} />
    <form class="form" onSubmit=${form.onSubmit}>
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
      <${FormError} message=${form.error} />
      <${SubmitButton}
        busy=${form.busy}
        disabled=${unsupported || !code.trim()}
        icon=${keyIcon()}
        >Create passkey and continue<//
      >
    </form>
  <//>`;
};

/**
 * Registers a passkey with a checked invite.
 *
 * @param {{ code: string, invite: Invite }} props - The invite code and what it
 * is for
 * @returns {Markup} The explanation and form
 */
const InviteForm = ({ code, invite }) => {
  const [label, setLabel] = useState(invite.label);
  const unsupported = passkeySupportProblem() !== null;
  const form = useSubmit(
    async () => {
      await registerPasskey({ invite: code, label: label.trim() || undefined });
      navigate('/', { replace: true });
    },
    { describe: describePasskeyError }
  );

  return html`<p>
      You were invited to add a passkey to this dashboard. Valid until
      ${new Date(invite.expiresAt).toLocaleString()}; it works once.
    </p>
    <${SupportNotice} />
    <form class="form" onSubmit=${form.onSubmit}>
      <${TextField}
        label="Name for this passkey"
        value=${label}
        onInput=${setLabel}
      />
      <${FormError} message=${form.error} />
      <${SubmitButton}
        busy=${form.busy}
        disabled=${unsupported}
        icon=${keyIcon()}
        >Create passkey<//
      >
    </form>`;
};

/**
 * One-time invite link: `#/invite/<code>` registers another passkey without
 * being signed in.
 *
 * @param {{ code: string }} props - The invite code from the link
 * @returns {Markup} The page
 */
export const InvitePage = ({ code }) => {
  const [invite, setInvite] = useState(/** @type {Invite | null} */ (null));
  const [checkError, setCheckError] = useState(
    /** @type {Error | null} */ (null)
  );

  useEffect(() => {
    /** Checks the invite before offering to use it. */
    const check = async () => {
      try {
        const checked = await api.post('/auth/invites/check', { code });
        setInvite(checked);
      } catch (caught) {
        setCheckError(/** @type {Error} */ (caught));
      }
    };
    void check();
  }, [code]);

  /** @type {Markup} */
  let body = html`<${Loading} label="Checking the invite…" />`;
  if (checkError) {
    body = html`<${ErrorNotice}
        error=${checkError}
        title="This invite cannot be used"
      />
      <a class="button" href="#/">Go to sign in</a>`;
  } else if (invite) {
    body = html`<${InviteForm} code=${code} invite=${invite} />`;
  }

  return html`<${AuthCard} title="Add a passkey">${body}<//>`;
};

/**
 * Shown when the daemon does not answer at all.
 *
 * @param {{ error: Error, retry: () => void }} props - What failed, and a retry
 * @returns {Markup} The page
 */
export const UnreachablePage = ({ error, retry }) =>
  html`<${AuthCard} title="Cannot reach Vespiary">
    <${ErrorNotice}
      error=${error}
      retry=${retry}
      title="The daemon did not answer"
    />
  <//>`;
