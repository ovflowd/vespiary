import { useState } from 'preact/hooks';

import { CopyValue } from '../../components/buttons/copy-value.mjs';
import { SubmitButton } from '../../components/buttons/submit-button.mjs';
import { CancelButton, useDialogSubmit } from '../../components/dialog.mjs';
import { FormActions } from '../../components/fields/form-actions.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { SubmitForm } from '../../components/forms/submit-form.mjs';
import { GitLoginTool } from '../../components/login-tool.mjs';
import { reviewTerms } from '../../components/terms.mjs';
import { FormError } from '../../components/ui/form-error.mjs';
import { Time } from '../../components/ui/time.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import {
  accountIcon,
  kindLabel,
  KNOWN_HOSTS,
} from '../../lib/project-sources.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { DeviceProgress } from '../git/device-sign-in.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** @typedef {{ host: string, hostType: string }} Host */

const TOKEN_HINTS = /** @type {Record<string, string>} */ ({
  github:
    'Best is a fine-grained token for only the repositories you need: Contents (read and write), Metadata and Email addresses (read). No administration rights.',
  gitlab:
    'A personal access token with write_repository and read_user. No administration rights.',
  gitea:
    'A token with write:repository and read:user. No administration rights.',
  generic: 'What this host takes in place of a password.',
});

/** How a sign-in with a code of one's own goes on, checked by its session. */
export const SIGN_IN = {
  /**
   * @param {string} id - The sign-in
   * @param {AbortSignal} signal - Cancels the request
   * @returns {Promise<any>} The state of the sign-in.
   */
  poll: (id, signal) =>
    api.post(
      `/auth/profile/git/device/${encodeURIComponent(id)}/poll`,
      undefined,
      { signal }
    ),
  /**
   * @param {string} id - The sign-in
   * @param {AbortSignal} signal - Cancels the request
   * @returns {Promise<any>} The QR code of the sign-in.
   */
  qr: (id, signal) =>
    api.get(
      `/auth/profile/git/device/${encodeURIComponent(id)}/qr?format=svg`,
      { signal }
    ),
  /**
   * @param {string} id - The sign-in
   * @returns {Promise<any>} Settles once the sign-in is cancelled.
   */
  cancel: id => api.del(`/auth/profile/git/device/${encodeURIComponent(id)}`),
};

/**
 * Whether gh or glab can sign in on a host.
 *
 * @param {{ hostType: string }} host - The host
 * @returns {boolean} True for GitHub and GitLab
 */
const hasSignIn = ({ hostType }) =>
  hostType === 'github' || hostType === 'gitlab';

/**
 * Starts a sign-in with a code, for a new account or one of that label again.
 *
 * @param {Host & { label: string }} account - Where, and what it is called
 * @returns {Promise<any>} The code to enter
 */
const startSignIn = async ({ label, host, hostType }) => {
  const receipt = await reviewTerms(accountIcon({ hostType }));

  return api.post('/auth/profile/git/device', { label, host, ...receipt });
};

/**
 * The passkeys that can sign in as this person, and the open links that add one,
 * before they connect the first account: whoever holds one could use it.
 *
 * @returns {Markup} The list
 */
const OwnPasskeys = () => {
  const { data } = useResource(
    signal => api.get('/auth/profile', { signal }),
    [],
    { events: ['changed.person', 'changed.auth'], intervalMs: 60_000 }
  );
  /** @type {any[]} */
  const passkeys = data?.passkeys ?? [];
  /** @type {any[]} */
  const links = data?.invites ?? [];

  return passkeys.length > 0
    ? html`<div class="small own-passkeys">
        <p>
          These passkeys can sign in as you and use what you connect. If you do
          not know one, have it removed first.
        </p>
        <ul>
          ${passkeys.map(
            key =>
              html`<li key=${key.id}>
                ${key.label}<span class="muted"
                  >, added <${Time} at=${key.createdAt}
                /></span>
              </li>`
          )}
          ${links.map(
            link =>
              html`<li key=${link.idHash}>
                Invite link, not used yet<span class="muted"
                  >, expires <${Time} at=${link.expiresAt}
                /></span>
              </li>`
          )}
        </ul>
      </div>`
    : null;
};

/**
 * What a person agrees to by connecting an account. The first time, they also
 * see which passkeys can sign in as them.
 *
 * @param {{ git: any }} props - GET /auth/profile/git
 * @returns {Markup} The text
 */
const Consent = ({ git }) =>
  html`${git.accounts.length === 0 ? html`<${OwnPasskeys} />` : null}
    <div class="small muted">
      <p>
        Vespiary uses this for jobs you ask for, when you or the project choose
        it, up to landing on main.
      </p>
      ${
        git.shared
          ? html`<p>
              Others can start work here too, and all jobs run as one user of
              this server. Somebody with bad intent could change the files of
              your running job. The review of its exact commit is what catches
              that.
            </p>`
          : null
      }
    </div>`;

/**
 * The fields of the chosen way to connect.
 *
 * @param {{ method: string, hostType: string, draft: any, set: (key: string) => (value: string) => void, errors: Record<string, string> }}
 * props - The way, the kind of host, the form, its setters and field errors
 * @returns {Markup} The fields
 */
const CredentialField = ({ method, hostType, draft, set, errors }) => {
  if (method === 'cli') {
    return html`<p class="small">
      You get a code to enter on the host’s website. This reaches all your
      repositories
      there${hostType === 'github' ? ', a fine-grained token only those you pick' : ''}.
    </p>`;
  }

  return method === 'token'
    ? html`<${TextField}
        label="Token"
        type="password"
        mono=${true}
        value=${draft.token}
        onInput=${set('token')}
        required=${true}
        error=${errors.token}
        hint=${TOKEN_HINTS[hostType]}
      />`
    : html`<${TextField}
        label="Private key"
        multiline=${true}
        mono=${true}
        spellcheck=${false}
        value=${draft.privateKey}
        onInput=${set('privateKey')}
        error=${errors.privateKey}
        rows=${3}
        hint=${`Leave this empty for a new key.${hostType === 'generic' ? '' : ' With a key alone the host does not say which addresses are yours. To commit under your own name, connect a token or sign in.'}`}
      />`;
};

/**
 * Connects an account with what the form holds.
 *
 * @param {Host} host - Where
 * @param {{ label: string, method: string, token: string, privateKey: string }}
 * draft - The form
 * @returns {Promise<any>} The person's Git, or a started sign-in
 */
const connect = async (host, { label, method, token, privateKey }) => {
  if (method === 'cli') {
    return startSignIn({ ...host, label });
  }

  const receipt = await reviewTerms(accountIcon(host));

  return api.post('/auth/profile/git/accounts', {
    label,
    host: host.host,
    method,
    ...(method === 'token' && { token }),
    ...(method === 'ssh' && privateKey.trim() && { privateKey }),
    ...receipt,
  });
};

/**
 * What to call the first account on a host.
 *
 * @param {string} host - The host
 * @returns {string} e.g. `GitHub`
 */
const nameOf = host => kindLabel(KNOWN_HOSTS[host] ?? host);

/**
 * The buttons under a form that connects. A sign-in with a code needs gh or
 * glab on this node, and says so where one is missing.
 *
 * @param {{ method: string, hostType: string, busy: boolean, disabled: boolean, label: string, onCancel: () => void }}
 * props - The way and the kind of host, whether it is sent, whether something
 * is missing, what the button says without a code, and the cancel handler
 * @returns {Markup} The buttons
 */
const ConnectActions = ({
  method,
  hostType,
  busy,
  disabled,
  label,
  onCancel,
}) =>
  html`<${FormActions}>
    <${CancelButton} onCancel=${onCancel}>Cancel<//>
    <${GitLoginTool} method=${method} hostType=${hostType}
      ><${SubmitButton} busy=${busy} disabled=${disabled}
        >${method === 'cli' ? 'Get a code' : label}<//
      ><//
    >
  <//>`;

/**
 * The key Vespiary made for an account, to add at the host.
 *
 * @param {{ account: any, onDone: () => void }} props - The new account, and
 * what is called when finished
 * @returns {Markup} The key
 */
const NewKey = ({ account, onDone }) =>
  html`<div class="stack">
    <p>
      Add this public key to your account on ${account.host}, with write access.
    </p>
    <${CopyValue} value=${account.publicKey} label="Copy public key" />
    <${FormActions}>
      <button type="button" class="primary" onClick=${onDone}>Done</button>
    <//>
  </div>`;

/**
 * What the form to connect an account holds, with what follows from it.
 *
 * @param {any} git - GET /auth/profile/git
 * @returns {{ draft: any, set: (key: string) => (value: string) => void, host: Host, method: string, label: string, taken: boolean }}
 * The fields and their setters, the host, a way to connect it has, the label,
 * and whether the usual one is in use
 */
const useConnectDraft = git => {
  const [draft, setDraft] = useState({
    host: 'github.com',
    method: 'cli',
    label: '',
    token: '',
    privateKey: '',
  });
  const host = git.hosts.find(
    (/** @type {Host} */ item) => item.host === draft.host
  );
  const usual = nameOf(draft.host);
  const taken = git.accounts.some(
    (/** @type {any} */ account) => account.label === usual
  );

  return {
    draft,
    /**
     * @param {string} key - A field
     * @returns {(value: string) => void} The change handler of that field.
     */
    set: key => value => setDraft(current => ({ ...current, [key]: value })),
    host,
    method: draft.method === 'cli' && !hasSignIn(host) ? 'token' : draft.method,
    label: draft.label.trim() || (taken ? '' : usual),
    taken,
  };
};

/**
 * The host and the way to connect.
 *
 * @param {{ git: any, form: ReturnType<typeof useConnectDraft> }} props - The
 * hosts, and the form
 * @returns {Markup} Both lists
 */
const HostFields = ({ git, form: { draft, set, host, method } }) =>
  html`<div class="form-grid">
    <${SelectField}
      label="Host"
      value=${draft.host}
      onChange=${set('host')}
      options=${git.hosts.map((/** @type {Host} */ item) => item.host)}
    />
    <${SelectField}
      label="Connect with"
      value=${method}
      onChange=${set('method')}
      options=${[
        ...(hasSignIn(host)
          ? [{ value: 'cli', label: 'Sign-in with a code' }]
          : []),
        { value: 'token', label: 'Access token' },
        { value: 'ssh', label: 'SSH key' },
      ]}
    />
  </div>`;

/**
 * @param {any} result - What connecting answered
 * @returns {any} The account it made, among the person's accounts
 */
const connected = result =>
  result.accounts?.find((/** @type {any} */ item) => item.id === result.id);

/**
 * Connects a Git account of one's own: the host, then a sign-in with a code, a
 * token or an SSH key.
 *
 * @param {{ git: any, onDone: () => void }} props - GET /auth/profile/git, and
 * what is called when finished or cancelled
 * @returns {Markup} The form, then the code or the key to register
 */
export const ConnectForm = ({ git, onDone }) => {
  const form = useConnectDraft(git);
  const { draft, set, host, method, label, taken } = form;
  const [session, setSession] = useState(/** @type {any} */ (null));
  const [keyed, setKeyed] = useState(/** @type {any} */ (null));
  const submit = useDialogSubmit(
    () => connect(host, { ...draft, method, label }),
    result => {
      const account = connected(result);
      if (method === 'cli') {
        setSession(result);
      } else if (account?.publicKey) {
        setKeyed(account);
      } else {
        onDone();
      }
    }
  );

  if (session) {
    return html`<${DeviceProgress}
      session=${session}
      setSession=${setSession}
      calls=${SIGN_IN}
      onDone=${onDone}
    />`;
  }

  if (keyed) {
    return html`<${NewKey} account=${keyed} onDone=${onDone} />`;
  }

  return html`<${SubmitForm} submission=${submit}>
    <${HostFields} git=${git} form=${form} />
    <${CredentialField}
      method=${method}
      hostType=${host.hostType}
      draft=${draft}
      set=${set}
      errors=${submit.errors}
    />
    <${TextField}
      label="Label"
      value=${draft.label}
      onInput=${set('label')}
      placeholder=${taken ? undefined : label}
      required=${taken}
      error=${submit.errors.label}
      hint="Only you see it. It tells your accounts apart."
    />
    <${Consent} git=${git} />
    <${FormError} message=${submit.error} />
    <${ConnectActions}
      method=${method}
      hostType=${host.hostType}
      busy=${submit.busy}
      disabled=${!label || (method === 'token' && !draft.token.trim())}
      label="Connect"
      onCancel=${onDone}
    />
  <//>`;
};

/**
 * Gives an account a new token, or signs it in again with a code.
 *
 * @param {{ account: any, onDone: () => void }} props - The account, and what
 * is called when finished or cancelled
 * @returns {Markup} The form, then the code
 */
export const RenewForm = ({ account, onDone }) => {
  const [token, setToken] = useState('');
  const [session, setSession] = useState(/** @type {any} */ (null));
  const again = account.method === 'cli';
  const submit = useDialogSubmit(
    () =>
      again
        ? startSignIn(account)
        : api.patch(
            `/auth/profile/git/accounts/${encodeURIComponent(account.id)}`,
            { token }
          ),
    result => (again ? setSession(result) : onDone())
  );

  if (session) {
    return html`<${DeviceProgress}
      session=${session}
      setSession=${setSession}
      calls=${SIGN_IN}
      onDone=${onDone}
    />`;
  }

  return html`<${SubmitForm} submission=${submit}>
    ${
      again
        ? html`<p>
            You get a code to enter on ${account.host}. Sign in there as
            ${account.login ?? 'the same user'}.
          </p>`
        : html`<${TextField}
            label="New token"
            type="password"
            mono=${true}
            value=${token}
            onInput=${setToken}
            required=${true}
            error=${submit.errors.token}
            hint=${TOKEN_HINTS[account.hostType]}
          />`
    }
    <${FormError} message=${submit.error} />
    <${ConnectActions}
      method=${account.method}
      hostType=${account.hostType}
      busy=${submit.busy}
      disabled=${!again && !token.trim()}
      label="Renew"
      onCancel=${onDone}
    />
  <//>`;
};
