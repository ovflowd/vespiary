import { ConfirmHost } from './components/dialog.mjs';
import { DraftProvider } from './components/draft-status.mjs';
import { SkeletonCard } from './components/skeleton.mjs';
import { TermsHost } from './components/terms.mjs';
import { Toasts } from './components/toasts.mjs';
import { html } from './lib/html.mjs';
import { location, match } from './lib/router.mjs';
import { authError, authState } from './lib/session.mjs';
import { InvitePage, LoginPage, UnreachablePage } from './pages/auth.mjs';
import { FirstPasskeyPage } from './pages/setup/first-passkey.mjs';
import { recheckSession, SignedIn } from './signed-in.mjs';

/** @import { AuthState, Markup } from './types.d.ts' */

/**
 * What to show for the session state: an invite, an error, sign-in, first-run
 * setup, or the dashboard.
 *
 * @param {AuthState | null} state - The session state, null while loading
 * @param {Record<string, string> | null} invite - Parameters of an invite link
 * @returns {Markup} The screen
 */
const screen = (state, invite) => {
  if (invite) {
    return html`<${InvitePage} code=${invite.code} />`;
  }

  if (!state && authError.value) {
    return html`<${UnreachablePage}
      error=${authError.value}
      retry=${recheckSession}
    />`;
  }

  if (!state) {
    return html`<main class="auth-page">
      <${SkeletonCard} label="Connecting to Vespiary…" />
    </main>`;
  }

  if (state.authenticated) {
    return html`<${DraftProvider}
      scope=${state.user?.person?.id ?? state.user?.actor ?? 'session'}
      ><${SignedIn}
    /><//>`;
  }

  if (!state.setup.completed) {
    return html`<${DraftProvider} scope="setup"><${FirstPasskeyPage} /><//>`;
  }

  return html`<${LoginPage} />`;
};

/**
 * The whole app: the screen for the session state, toasts and confirmation
 * dialogs.
 *
 * @returns {Markup} The app
 */
export const App = () => {
  const invite = match('/invite/:code', location.value.path);

  return html`${screen(authState.value, invite)}<${Toasts} /><${ConfirmHost} /><${TermsHost} />`;
};
