import { useEffect, useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons/action-button.mjs';
import { confirmAction, Modal } from '../../components/dialog.mjs';
import { GitLoginTool } from '../../components/login-tool.mjs';
import { GitAccountList } from '../../components/people/git.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { location, setQuery } from '../../lib/router.mjs';
import { toast, toastError } from '../../lib/toast.mjs';
import { usePrefixedId } from '../../lib/use-prefixed-id.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { DeviceProgress } from '../git/device-sign-in.mjs';
import { SIGN_IN } from './git-connect.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** @typedef {{ host: string, hostType: string, via: 'code' | 'redirect' }} LinkHost */

/**
 * Why a host sent no code back, in Vespiary's words: anybody can write any
 * words into a link to this page.
 *
 * @param {string | null} error - The OAuth error code
 * @param {string | null} description - What the host added to it
 * @returns {string} The message
 */
const refusal = (error, description) => {
  // Gitea's words for a person who authorized this app for something else.
  if (description === 'a grant exists with different scope') {
    return 'Your Gitea account already authorizes this application for something else. Revoke it in Gitea under Settings, Applications, then link again.';
  }

  return !error || error === 'access_denied'
    ? 'The sign-in was declined.'
    : 'The host did not complete the sign-in.';
};

/**
 * Finishes the sign-in a host sent the browser back from, once, and takes what
 * it sent out of the address.
 *
 * @param {() => Promise<void>} reload - Reads the linked accounts again
 * @returns {void}
 */
const useLinkReturn = reload => {
  const query = location.value.query;
  const state = query.get('state');
  const code = query.get('code');
  const error = query.get('error');
  const description = query.get('error_description');

  useEffect(() => {
    if (!state?.startsWith('vgs_')) {
      return;
    }
    setQuery({ state: null, code: null, error: null, error_description: null });
    /** Sends the one-time code to the daemon. */
    const finish = async () => {
      if (!code) {
        toast(refusal(error, description), 'danger');
        return;
      }
      try {
        const answer = await api.post('/auth/profile/git/links/finish', {
          state,
          code,
        });
        const link = answer.links?.find(
          (/** @type {any} */ item) => item.id === answer.linked
        );
        toast(
          link ? `Linked ${link.login} on ${link.host}.` : 'Account linked.',
          'ok'
        );
        await reload();
      } catch (failure) {
        toastError(failure);
      }
    };
    void finish();
  }, [state, code, error, description, reload]);
};

/**
 * Starts the sign-in at a host: the browser goes there, or a code is shown.
 *
 * @param {LinkHost} host - Where
 * @param {(session: any) => void} show - Shows the code
 * @returns {Promise<void>}
 */
const signIn = async ({ host, via }, show) => {
  const started = await api.post('/auth/profile/git/links', { host });

  if (via === 'redirect') {
    window.location.assign(started.url);
  } else {
    show(started);
  }
};

/**
 * Removes a linked account after a confirmation.
 *
 * @param {{ id: string, host: string }} link - The link
 * @param {() => Promise<void>} reload - Reads them again
 * @returns {Promise<void>}
 */
const unlink = async ({ id, host }, reload) => {
  const ok = await confirmAction({
    title: `Unlink your ${host} account?`,
    body: `What ${host} shows under it no longer counts as yours.`,
    confirmLabel: 'Unlink',
    danger: true,
  });

  if (ok) {
    await api.del(`/auth/profile/git/links/${encodeURIComponent(id)}`);
    toast('Account unlinked.', 'ok');
    await reload();
  }
};

/**
 * A button for each host an account can be linked on. A sign-in with a code
 * needs gh or glab on this node, and says so where one is missing.
 *
 * @param {{ hosts: LinkHost[], show: (session: any) => void }} props - The
 * hosts, and what shows a code
 * @returns {Markup} The buttons
 */
const HostButtons = ({ hosts, show }) =>
  html`<div class="row">
    ${hosts.map(item => {
      const button = html`<${ActionButton}
        class="small"
        onClick=${() => signIn(item, show)}
        >Link ${item.host}<//
      >`;

      return item.via === 'code'
        ? html`<${GitLoginTool}
            key=${item.host}
            method="cli"
            hostType=${item.hostType}
            >${button}<//
          >`
        : html`<span key=${item.host}>${button}</span>`;
    })}
  </div>`;

/**
 * What a sign-in with a code grants at the host, for those who have one.
 *
 * @param {{ hosts: LinkHost[] }} props - The hosts
 * @returns {Markup | undefined} The note, when one of them signs in that way
 */
const CliAccess = ({ hosts }) =>
  hosts.some(item => item.via === 'code')
    ? html`<p class="muted small">
        A sign-in with a code is one of GitHub CLI (gh) or GitLab CLI (glab):
        the host asks you to allow it its usual access, far more than saying who
        you are, and lists it until you end it in your settings there, under
        Applications. The code ends after 5 minutes. Enter it yourself, and
        never send it to anybody.
      </p>`
    : undefined;

/**
 * The accounts at Git hosts the signed-in person proved to be theirs, and the
 * sign-in that links one. Nothing where no host can be linked.
 *
 * @returns {Markup} The section
 */
export const LinkedAccounts = () => {
  const titleId = usePrefixedId('links');
  const [session, setSession] = useState(/** @type {any} */ (null));
  const { data, error, reload } = useResource(
    signal => api.get('/auth/profile/git/links', { signal }),
    [],
    { events: ['git.updated', 'settings.changed'] }
  );
  useLinkReturn(reload);

  if (!data) {
    return error
      ? html`<${ErrorNotice} error=${error} retry=${reload} />`
      : null;
  }

  const { links = [], hosts = [] } = data;

  if (links.length === 0 && hosts.length === 0) {
    return null;
  }

  /** Closes the code and reads the accounts again. */
  const close = () => {
    setSession(null);
    void reload();
  };

  return html`<section class="access" aria-labelledby=${titleId}>
    <h3 class="access-title" id=${titleId}>Your accounts on Git hosts</h3>
    <p class="muted small">
      Sign in at a host to show that an account there is yours: what that
      account writes there then counts as yours. Vespiary keeps no token from
      it. Owners see the host and your login.
    </p>
    <${CliAccess} hosts=${hosts} />
    <${ErrorNotice} error=${error} retry=${reload} />
    <${GitAccountList}
      title="Linked"
      accounts=${links}
      removeLabel=${(/** @type {any} */ { host, login }) => `Unlink ${login} on ${host}`}
      onRemove=${(/** @type {any} */ link) => unlink(link, reload)}
    />
    <${HostButtons} hosts=${hosts} show=${setSession} />
    <${Modal}
      open=${session !== null}
      title="Link a Git account"
      onClose=${close}
      >${
        session &&
        html`<${DeviceProgress}
          session=${session}
          setSession=${setSession}
          calls=${SIGN_IN}
          onDone=${close}
        />`
      }<//
    >
  </section>`;
};
