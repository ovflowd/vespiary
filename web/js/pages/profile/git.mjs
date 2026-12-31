import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons/action-button.mjs';
import { CopyButton } from '../../components/buttons/copy-button.mjs';
import { confirmAction, Modal } from '../../components/dialog.mjs';
import { IntegrationIcon } from '../../components/integration-icon.mjs';
import { GitLoginTool } from '../../components/login-tool.mjs';
import {
  PreferenceCard,
  PreferenceRow,
} from '../../components/preference-card.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { Time } from '../../components/ui/time.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { accountIcon } from '../../lib/project-sources.mjs';
import { authState } from '../../lib/session.mjs';
import { toast } from '../../lib/toast.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { ConnectForm, RenewForm } from './git-connect.mjs';
import { freeAddresses, NameForm } from './git-name.mjs';

/** @import { Markup, Tone } from '../../types.d.ts' */

/** @typedef {{ git: any, reload: () => Promise<void>, open: (dialog: Dialog) => void }} Shared */
/** @typedef {{ kind: 'connect' | 'name' } | { kind: 'renew', account: any }} Dialog */

const METHODS = /** @type {Record<string, string>} */ ({
  cli: 'signed in with a code',
  token: 'with a token',
  ssh: 'with an SSH key',
});

/** What goes with an account, and what to do about it on the host. */
const CREDENTIALS = /** @type {Record<string, [string, string]>} */ ({
  cli: ['sign-in', 'end the sign-in'],
  token: ['token', 'delete the token'],
  ssh: ['key', 'delete the key'],
});

/** What the last test of an account says. The rest is in its detail. */
const STATES = /** @type {Record<string, [string, Tone]>} */ ({
  ok: ['Works', 'ok'],
  warn: ['Works', 'warn'],
  fail: ['Does not work', 'danger'],
});

/**
 * Whether an item shares its place with another one, so that a default means
 * something.
 *
 * @param {any[]} items - The accounts or names
 * @param {any} item - One of them
 * @param {string} place - The field that says where it counts
 * @returns {boolean} True when there is another
 */
const hasRival = (items, item, place) =>
  items.some(other => other.id !== item.id && other[place] === item[place]);

/**
 * The marker of a default, or the button that makes it one, where there are
 * two to choose from.
 *
 * @param {{ rival: boolean, item: any, name: string, onPrefer: () => Promise<void> }}
 * props - Whether there is another, the item, its name and the change
 * @returns {Markup} The button, or nothing
 */
const DefaultControl = ({ rival, item, name, onPrefer }) =>
  rival && !item.isDefault
    ? html`<${ActionButton}
        class="small"
        label=${`Make default: ${name}`}
        onClick=${onPrefer}
        >Make default<//
      >`
    : null;

/**
 * Removes an account after a confirmation.
 *
 * @param {any} git - GET /auth/profile/git
 * @param {any} account - The account
 * @param {() => Promise<void>} reload - Reads it again
 * @returns {Promise<void>}
 */
const removeAccount = async (git, account, reload) => {
  const named = git.profiles.some(
    (/** @type {any} */ item) => item.account === account.id
  );
  const [what, elsewhere] = CREDENTIALS[account.method] ?? [];
  const ok = await confirmAction({
    title: `Remove your account “${account.label}”?`,
    body: `Vespiary deletes its ${what}.${named ? ' Names that no other account confirms for the same place go too.' : ''} Also ${elsewhere} on ${account.host}: a restored backup would bring it back here.`,
    confirmLabel: 'Remove',
    danger: true,
  });

  if (ok) {
    await api.del(
      `/auth/profile/git/accounts/${encodeURIComponent(account.id)}`
    );
    toast('Account removed.', 'ok');
    await reload();
  }
};

/**
 * Who an account is, how it is connected and how it does.
 *
 * @param {{ account: any, preferred: boolean }} props - The account, and
 * whether it is the default among several
 * @returns {Markup} The lines under its label
 */
const AccountDetails = ({ account, preferred }) => {
  const { login, host, method, check, expiresAt } = account;
  const [state, tone] = STATES[check?.status] ?? [];

  return html`<div>
      ${login ? `${login} on ${host}` : host},
      ${METHODS[method]}${preferred ? ', your default there' : ''}
    </div>
    ${
      state || expiresAt
        ? html`<div>
            ${state ? html`<${Badge} tone=${tone}>${state}<//>` : null}
            ${expiresAt ? html` Expires <${Time} at=${expiresAt} />` : null}
          </div>`
        : null
    }
    ${check?.detail ? html`<div>${check.detail}</div>` : null}
    <${GitLoginTool} method=${method} hostType=${account.hostType} />`;
};

/**
 * One account with its controls.
 *
 * @param {Shared & { account: any }} props - The account, everything around
 * it, and what opens a dialog
 * @returns {Markup} The row
 */
const AccountRow = ({ git, account, reload, open }) => {
  const id = encodeURIComponent(account.id);
  const rival = hasRival(git.accounts, account, 'host');
  const { method, check } = account;
  const canAsk =
    account.hostType !== 'generic' && method !== 'ssh' && !check?.unreadable;
  // gh and glab renew their sign-in themselves while it works, and only one
  // that can be read is signed in again.
  const canRenew =
    method === 'token' ||
    (method === 'cli' && check?.status !== 'ok' && !check?.unreadable);
  /** Asks the host about it. */
  const test = async () => {
    await api.post(`/auth/profile/git/accounts/${id}/test`);
    await reload();
  };
  /** Makes it the one used on its host. */
  const prefer = async () => {
    await api.patch(`/auth/profile/git/accounts/${id}`, { default: true });
    await reload();
  };

  return html`<${PreferenceRow}
    label=${account.label}
    icon=${html`<${IntegrationIcon} kind=${accountIcon(account)} size="small" />`}
    description=${html`<${AccountDetails} account=${account} preferred=${rival && account.isDefault} />`}
  >
    ${account.publicKey ? html`<${CopyButton} text=${account.publicKey} label="Copy public key" name=${`Copy public key of ${account.label}`} />` : null}
    <${DefaultControl}
      rival=${rival}
      item=${account}
      name=${account.label}
      onPrefer=${prefer}
    />
    ${canAsk ? html`<${ActionButton} class="small" label=${`Test ${account.label}`} onClick=${test}>Test<//>` : null}
    ${
      canRenew
        ? html`<button
            type="button"
            class="small"
            aria-label=${`${method === 'cli' ? 'Sign in again to' : 'Renew'} ${account.label}`}
            onClick=${() => open({ kind: 'renew', account })}
          >
            ${method === 'cli' ? 'Sign in again' : 'Renew'}
          </button>`
        : null
    }
    <${ActionButton}
      class="small danger"
      label=${`Remove ${account.label}`}
      onClick=${() => removeAccount(git, account, reload)}
      >Remove<//
    >
  <//>`;
};

/**
 * One name to commit as.
 *
 * @param {Shared & { profile: any }} props - The name and everything around it
 * @returns {Markup} The row
 */
const NameRow = ({ git, profile, reload }) => {
  const id = encodeURIComponent(profile.id);
  const rival =
    profile.confirmed &&
    hasRival(
      git.profiles.filter((/** @type {any} */ item) => item.confirmed),
      profile,
      'onlyOn'
    );
  const account = git.accounts.find(
    (/** @type {any} */ item) => item.id === profile.account
  );
  const problem =
    account?.hostType === 'generic'
      ? 'Somebody else here has this address.'
      : `${account?.host} no longer confirms this address.`;
  /** Makes it the one used where it counts. */
  const prefer = async () => {
    await api.patch(`/auth/profile/git/profiles/${id}`, { default: true });
    await reload();
  };
  /** Removes it. */
  const remove = async () => {
    await api.del(`/auth/profile/git/profiles/${id}`);
    toast('Name removed.', 'ok');
    await reload();
  };

  return html`<${PreferenceRow}
    label=${profile.name}
    description=${html`<div class="break">
        ${profile.email}${profile.onlyOn ? `, on ${profile.onlyOn} only` : ''}${rival && profile.isDefault ? ', your default' : ''}
      </div>
      ${profile.confirmed ? null : html`<div><${Badge} tone="danger">Not used<//> ${problem}</div>`}`}
  >
    <${DefaultControl}
      rival=${rival}
      item=${profile}
      name=${profile.email}
      onPrefer=${prefer}
    />
    <${ActionButton}
      class="small danger"
      label=${`Remove ${profile.email}`}
      onClick=${remove}
      >Remove<//
    >
  <//>`;
};

/**
 * The accounts, with the button that connects one.
 *
 * @param {Shared} props - Everything stored, and what opens a dialog
 * @returns {Markup} The section
 */
const Accounts = props =>
  html`<${PreferenceCard}
    title="Git accounts"
    description="How Vespiary gets into a host as you. Only you can connect or change them. Owners see the host and your login there, and can remove one."
    actions=${html`<button
      type="button"
      class="small primary"
      onClick=${() => props.open({ kind: 'connect' })}
    >
      Connect an account
    </button>`}
  >
    ${
      props.git.accounts.length > 0
        ? props.git.accounts.map(
            (/** @type {any} */ account) =>
              html`<${AccountRow}
                key=${account.id}
                account=${account}
                ...${props}
              />`
          )
        : html`<p>No account connected yet.</p>`
    }
  <//>`;

/**
 * What the names say while there are none.
 *
 * @param {any} git - GET /auth/profile/git
 * @param {boolean} canAdd - Whether there is an address for one
 * @returns {string} What to do next
 */
const noNames = (git, canAdd) => {
  if (git.accounts.length === 0) {
    return 'Connect an account first.';
  }

  return canAdd
    ? 'No name added yet.'
    : 'None of your accounts confirms an address. Connect one with a token or a code.';
};

/**
 * The names, with the button that adds one once there is an address for it.
 *
 * @param {Shared} props - Everything stored, and what opens a dialog
 * @returns {Markup} The section
 */
const Names = props => {
  const canAdd = freeAddresses(props.git).length > 0;

  return html`<${PreferenceCard}
    title="Commit as"
    description="The name and address on commits made for you. The address has to be one your host confirmed as yours."
    actions=${html`<button
      type="button"
      class="small"
      disabled=${!canAdd}
      onClick=${() => props.open({ kind: 'name' })}
    >
      Add a name
    </button>`}
  >
    ${
      props.git.profiles.length > 0
        ? props.git.profiles.map(
            (/** @type {any} */ profile) =>
              html`<${NameRow}
                key=${profile.id}
                profile=${profile}
                ...${props}
              />`
          )
        : html`<p>${noNames(props.git, canAdd)}</p>`
    }
  <//>`;
};

/**
 * The title and the form of a dialog.
 *
 * @param {Dialog} dialog - Which one
 * @param {any} git - GET /auth/profile/git
 * @param {() => void} onDone - Closes it
 * @returns {{ title: string, form: Markup }} Both
 */
const contentOf = (dialog, git, onDone) => {
  switch (dialog.kind) {
    case 'renew':
      return {
        title: `Renew “${dialog.account.label}”`,
        form: html`<${RenewForm} account=${dialog.account} onDone=${onDone} />`,
      };
    case 'name':
      return {
        title: 'Add a name',
        form: html`<${NameForm}
          git=${git}
          name=${authState.value?.user?.person?.name ?? ''}
          onDone=${onDone}
        />`,
      };
    default:
      return {
        title: 'Connect a Git account',
        form: html`<${ConnectForm} git=${git} onDone=${onDone} />`,
      };
  }
};

/**
 * A person's own Git accounts, and the names they commit as.
 *
 * @returns {Markup} The tab
 */
export const GitTab = () => {
  const [dialog, setDialog] = useState(/** @type {Dialog | null} */ (null));
  const {
    data: git,
    error,
    reload,
  } = useResource(signal => api.get('/auth/profile/git', { signal }), [], {
    events: ['git.updated'],
  });

  if (!git) {
    return error
      ? html`<${ErrorNotice} error=${error} retry=${reload} />`
      : html`<${SkeletonCard}
          shape="form"
          label="Loading your Git accounts"
        />`;
  }

  /** Closes the dialog and reads everything again. */
  const close = () => {
    setDialog(null);
    void reload();
  };
  const props = { git, reload, open: setDialog };
  const content = dialog && contentOf(dialog, git, close);

  return html`<${ErrorNotice} error=${error} retry=${reload} />
    <${Accounts} ...${props} />
    <${Names} ...${props} />
    <${Modal}
      open=${content !== null}
      title=${content?.title ?? ''}
      onClose=${close}
      >${content?.form}<//
    >`;
};
