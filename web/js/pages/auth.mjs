import { useEffect, useState } from 'preact/hooks';

import { SubmitButton } from '../components/buttons.mjs';
import { Disclosure } from '../components/disclosure.mjs';
import { TextField } from '../components/fields.mjs';
import { Icon } from '../components/icons.mjs';
import { Notice } from '../components/notice.mjs';
import { SkeletonCard } from '../components/skeleton.mjs';
import { ErrorNotice, FormError, Spinner } from '../components/ui.mjs';
import { api } from '../lib/api.mjs';
import { useSubmit } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { href, navigate } from '../lib/router.mjs';
import {
  authState,
  describePasskeyError,
  deviceLabel,
  passkeySupportProblem,
  registerPasskey,
  signIn,
} from '../lib/session.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * @typedef {{ label: string, expiresAt: number, person: { name: string } | null }}
 * Invite
 */

/**
 * The passkey icon of the auth buttons, shown while idle.
 *
 * @returns {Markup} The icon
 */
export const keyIcon = () => html`<${Icon} name="key" />`;

/**
 * The card every signed-out page is laid out in; also sets the document title.
 *
 * @param {{ title: string, children: Markup }} props - Heading and content
 * @returns {Markup} The page
 */
export const AuthCard = ({ title, children }) => {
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
export const SupportNotice = () => {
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
      This dashboard uses passkeys, not passwords. Use the passkey you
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
    <${Disclosure} icon="info" label="No passkey for this dashboard?">
      <p class="small">
        Ask an owner for an invite link (People → Invite), or create one on the
        server with <code>vespiary people invite "your name"</code>.
      </p>
    <//>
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
  const [label, setLabel] = useState(invite.label || deviceLabel());
  const unsupported = passkeySupportProblem() !== null;
  const form = useSubmit(
    async () => {
      await registerPasskey({ invite: code, label: label.trim() || undefined });
      navigate('/', { replace: true });
    },
    { describe: describePasskeyError }
  );

  return html`<p>
      You were invited to add a passkey to this dashboard
      ${invite.person ? html`for <strong>${invite.person.name}</strong>` : null}.
      The passkey can do what the invited person’s roles allow. The invite works
      once and expires on ${new Date(invite.expiresAt).toLocaleString()}.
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
    const controller = new AbortController();
    const { signal } = controller;
    setInvite(null);
    setCheckError(null);
    /** Checks the invite before offering to use it. */
    const check = async () => {
      try {
        const checked = await api.post(
          '/auth/invites/check',
          { code },
          { signal }
        );
        if (!signal.aborted) {
          setInvite(checked);
        }
      } catch (caught) {
        if (!signal.aborted) {
          setCheckError(/** @type {Error} */ (caught));
        }
      }
    };
    void check();

    return () => controller.abort();
  }, [code]);

  /** @type {Markup} */
  let body = html`<${SkeletonCard}
    shape="form"
    label="Checking the invite…"
  />`;
  if (checkError) {
    body = html`<${ErrorNotice}
        error=${checkError}
        title="This invite cannot be used"
      />
      <a class="button" href=${href('/')}
        ><${Icon} name="login" />Go to sign in</a
      >`;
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
