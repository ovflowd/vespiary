import { useState } from 'preact/hooks';

import { CopyValue } from '../../components/buttons.mjs';
import { ChannelForm } from '../../components/channels/channel-form.mjs';
import { Modal } from '../../components/dialog.mjs';
import { ProviderAccounts } from '../../components/forms/account-cards.mjs';
import { Marketplace, catalogueHref } from '../../components/marketplace.mjs';
import { Skeleton } from '../../components/skeleton.mjs';
import {
  Empty,
  PageHeader,
  ErrorNotice,
  Loaded,
} from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { canSignIn } from '../../lib/login.mjs';
import { href, location } from '../../lib/router.mjs';
import { settingsPath } from '../../lib/settings-search.mjs';
import { SignIn } from '../accounts/sign-in.mjs';
import { AccountForm as GitAccountForm } from '../git/account-form.mjs';
import { RemoteForm } from '../projects/remote-form.mjs';
import {
  IntegrationDetail,
  listing,
  LOCAL_KINDS,
} from './catalogue-detail.mjs';
import { useIntegrations } from './overview.mjs';
import { GROUP_TITLES } from './sections.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * How to connect a kind whose form is elsewhere: GitHub Actions pools are
 * added in the Runners section once the slots are installed as root, and a
 * local runtime needs only a model. The link to the section closes the
 * dialog, which would otherwise stay open over it on the same page.
 *
 * @param {{ kind: any, onDone: () => void }} props - The kind and the close
 * handler
 * @returns {Markup} The instructions
 */
const AddedElsewhere = ({ kind, onDone }) =>
  html`<div class="stack">
    ${
      kind.group === 'ci'
        ? html`<p>
            Install the runner slots on a node as root, then use
            <strong>Add pool</strong> in the
            <a href=${href('/integrations/runners')} onClick=${onDone}
              >Runners</a
            >
            section. A pool uses a GitHub integration from the Git section or
            its own App or token. The pool's slots, jobs and logs are in the
            Runners section too.
          </p>`
        : html`<p>
            ${kind.label} runs on each node. Set the model it serves with the
            command below or in
            <a href=${href(settingsPath('providers', kind.kind))}
              >Settings → providers</a
            >.
          </p>`
    }
    <${CopyValue} value=${kind.add} />
    <div class="actions">
      <button type="button" onClick=${onDone}>Done</button>
    </div>
  </div>`;

/**
 * @typedef {object} ConnectProps
 * @property {any} kind - The kind picked
 * @property {string[]} channelIds - Chat channel ids already taken
 * @property {() => void} onDone - Closes the dialog once something was added
 * @property {() => void} onCancel - Closes it with nothing added
 * @property {() => void} onAdded - Notes an addition the dialog stays open
 * after, so closing it later still reloads
 */

/**
 * The kind's own form, as its group's page has it. An agent lists the
 * provider's accounts first, with the form behind "Add another account"; an
 * account that signs in through its CLI goes on to the sign-in.
 *
 * @param {ConnectProps} props - The kind, the channel ids and the close
 * handlers
 * @returns {Markup} The form
 */
const ConnectForm = ({ kind, channelIds, onDone, onCancel, onAdded }) => {
  const [account, setAccount] = useState(/** @type {any} */ (null));

  if (account) {
    return html`<${SignIn}
      account=${account}
      onClose=${onDone}
      onDone=${onDone}
    />`;
  }

  if (kind.group === 'ci' || LOCAL_KINDS.has(kind.kind)) {
    return html`<${AddedElsewhere} kind=${kind} onDone=${onCancel} />`;
  }

  if (kind.group === 'agent') {
    return html`<${ProviderAccounts}
      provider=${kind.kind}
      onSignIn=${setAccount}
      onCancel=${onCancel}
      onDone=${(/** @type {any} */ added) => {
        if (added?.authKind === 'cli_login' && canSignIn(added)) {
          onAdded();
          setAccount(added);
        } else {
          onDone();
        }
      }}
    />`;
  }

  if (kind.group === 'git') {
    return html`<${GitAccountForm}
      hostType=${kind.kind === 'git' ? 'generic' : kind.kind}
      onDone=${onDone}
      onCancel=${onCancel}
    />`;
  }

  if (kind.group === 'file') {
    return html`<${RemoteForm}
      kind=${kind.kind}
      onDone=${onDone}
      onCancel=${onCancel}
    />`;
  }

  return html`<${ChannelForm}
    platform=${kind.kind}
    existingIds=${channelIds}
    onDone=${onDone}
    onCancel=${onCancel}
  />`;
};

/**
 * How many integrations there are of each kind.
 *
 * @param {any[]} items - The integrations
 * @returns {Map<string, number>} Counts by `<group>:<kind>`
 */
export const countByKind = items => {
  /** @type {Map<string, number>} */
  const counts = new Map();

  for (const item of items) {
    const key = `${item.group}:${item.kind}`;

    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  return counts;
};

const PATH = '/integrations/catalogue';

/**
 * Keep the form mounted only while its own kind is selected.
 * @param {{selected:any,connections:any[]|null,items:any[],reload:()=>Promise<void>}} props - Selected kind and inventory
 * @returns {Markup} Details and setup dialog
 */
const SelectedKind = ({ selected, connections, items, reload }) => {
  const [open, setOpen] = useState(false);
  /** Close and refresh even when the sign-in was cancelled after adding an account. */
  const close = () => {
    setOpen(false);
    void reload();
  };
  return html`<${IntegrationDetail}
      kind=${selected}
      connections=${connections}
      reload=${reload}
      onAdd=${() => setOpen(true)}
    />
    <${Modal}
      open=${open}
      title=${`Connect ${selected.label}`}
      onClose=${close}
      wide=${true}
    >
      <${ConnectForm}
        kind=${selected}
        channelIds=${items.filter(item => item.group === 'chat').map(item => item.ref)}
        onDone=${close}
        onCancel=${close}
        onAdded=${reload}
      />
    <//> `;
};

/**
 * @param {{id?:string}} props - Selected kind
 * @returns {Markup} Catalogue or selected integration and its existing setup dialog
 */
export const IntegrationCatalogue = ({ id }) => {
  const kinds = useResource(
    signal => api.get('/integrations/kinds', { signal }),
    []
  );
  const list = useIntegrations(null);
  /** @type {any[]} */
  const items = list.data?.integrations ?? [];
  /** @type {any[]} */
  const entries = kinds.data?.kinds ?? [];
  const counts = countByKind(items);
  const selected = entries.find(kind => kind.kind === id);
  /**
   * @param {any} kind - Selected kind
   * @returns {any[]} Its connections
   */
  const connections = kind =>
    items.filter(item => item.kind === kind.kind && item.group === kind.group);
  return html`<${PageHeader} title=${id ? 'Integration' : 'Add integration'} />
    <div class="stack">
      ${id ? html`<a href=${catalogueHref(PATH, location.value.query)}>← Back to catalogue</a>` : html`<a href=${href('/integrations')}>← Integrations</a>`}
      <${ErrorNotice} error=${kinds.error} retry=${kinds.reload} />
      <${ErrorNotice} error=${list.error} retry=${list.reload} />
      ${
        id
          ? html`<${Loaded}
              loading=${kinds.loading || list.loading}
              skeleton=${html`<${Skeleton} />`}
              empty=${!selected}
              fallback=${html`<${Empty} title="Integration not found" />`}
            >
              ${
                selected
                  ? html`<${SelectedKind}
                      key=${selected.kind}
                      selected=${selected}
                      connections=${list.error ? null : connections(selected)}
                      items=${items}
                      reload=${list.reload}
                    />`
                  : null
              }<//
            >`
          : html`<${Marketplace}
              path=${PATH}
              loading=${kinds.loading || list.loading}
              categories=${{ ...GROUP_TITLES, ci: 'Runners' }}
              items=${entries.map(kind => listing(kind, connections(kind), list.data && !list.error ? (counts.get(`${kind.group}:${kind.kind}`) ?? 0) : null))}
            />`
      }
    </div>`;
};
