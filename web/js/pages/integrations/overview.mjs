import { useState } from 'preact/hooks';

import { PairingPanel } from '../../components/channels/pairing-panel.mjs';
import { Modal } from '../../components/dialog.mjs';
import { EmptyIntegrationCard } from '../../components/integration-card.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { ErrorNotice, Loaded } from '../../components/ui.mjs';
import { useWindowsByAccount } from '../../components/usage-windows.mjs';
import { api } from '../../lib/api.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { byName } from '../../lib/integration-kinds.mjs';
import { SignIn } from '../accounts/sign-in.mjs';
import { ConnectionForm } from '../git/connection-form.mjs';
import { DeviceSignIn } from '../git/device-sign-in.mjs';
import { IntegrationItem } from './card.mjs';
import { GROUP_TITLES } from './sections.mjs';

/** @import { Markup, UsageWindow } from '../../types.d.ts' */

/** Events after which the list may have changed. */
const INTEGRATION_EVENTS = [
  'integration.terms',
  'git.updated',
  'source.updated',
  'runner.updated',
  'messaging.status',
  'settings.changed',
];

/** Each empty group's line, and its Connect button's accessible name. */
const EMPTY = /** @type {Record<string, { text: string, label: string }>} */ ({
  agent: {
    text: 'No provider accounts or local models yet.',
    label: 'Connect an agent provider',
  },
  git: {
    text: 'No git accounts yet. Jobs use the daemon user’s own git credentials.',
    label: 'Connect a git host',
  },
  file: {
    text: 'No SFTP, SCP or Samba remotes yet.',
    label: 'Connect a file remote',
  },
  ci: {
    text: 'No GitHub Actions runner pools yet.',
    label: 'Connect a runner pool',
  },
  chat: { text: 'No chat channels yet.', label: 'Connect a chat channel' },
});

/**
 * Every integration, or one group's, kept fresh.
 *
 * @param {string | null} group - The group, or null for all
 * @returns {import('../../types.d.ts').Resource<any>} The list
 */
export const useIntegrations = group =>
  useResource(
    signal =>
      group
        ? api.get(`/integrations?group=${encodeURIComponent(group)}`, {
            signal,
          })
        : api.get('/integrations', { signal }),
    [group],
    { events: INTEGRATION_EVENTS, intervalMs: 30_000 }
  );

/**
 * @typedef {object} GroupCardsProps
 * @property {string} group - The group
 * @property {any[]} items - Its integrations
 * @property {Map<string, UsageWindow[]>} [windows] - Agent accounts' usage
 * windows, by account id
 * @property {() => void} reload - Reloads the list
 * @property {(item: any) => void} onSignIn - Opens an integration's sign-in
 * @property {(item: any) => void} onPair - Opens a chat channel's pairing
 * @property {(group: string) => void} onConnect - Opens Add integration at
 * a group's kinds
 */

/**
 * One group's integrations as cards by name, or one box saying there are
 * none, with Connect.
 *
 * @param {GroupCardsProps} props - The group, its integrations, their usage,
 * a reload, the sign-in, the pairing and Connect
 * @returns {Markup} The cards
 */
const GroupCards = ({ group, items, windows, onConnect, ...actions }) =>
  html`<div class="integration-grid">
    ${
      items.length === 0
        ? html`<${EmptyIntegrationCard}
            group=${group}
            text=${EMPTY[group]?.text ?? 'Nothing connected yet.'}
            label=${EMPTY[group]?.label ?? 'Connect one'}
            onConnect=${() => onConnect(group)}
          />`
        : byName(items).map(
            item =>
              html`<${IntegrationItem}
                key=${`${item.kind}:${item.ref}`}
                item=${item}
                windows=${windows?.get(item.ref)}
                ...${actions}
              />`
          )
    }
  </div>`;

/**
 * The agent integrations as cards with their usage windows, which the
 * Accounts page showed and only agent accounts have.
 *
 * @param {GroupCardsProps} props - The agents, a reload and the sign-in
 * @returns {Markup} The cards
 */
const AgentCards = props => {
  const windows = useWindowsByAccount();

  return html`<${GroupCards} ...${props} windows=${windows} />`;
};

/**
 * Signs a git account in again with a code, gh or glab's or its app's, with
 * its host filled in.
 *
 * @param {{ id: string, onDone: () => void }} props - The account id, and
 * what is called when finished
 * @returns {Markup} The sign-in
 */
export const GitSignIn = ({ id, onDone }) => {
  const accounts = useResource(
    signal => api.get('/git/accounts', { signal }),
    []
  );
  const account = (accounts.data?.accounts ?? []).find(
    (/** @type {any} */ item) => item.id === id
  );

  return html`<${ErrorNotice}
      error=${accounts.error}
      retry=${accounts.reload}
    />
    <${Loaded}
      loading=${accounts.loading}
      skeleton=${html`<${SkeletonCard} shape="form" label="Loading sign-in methods" />`}
      empty=${!account}
      fallback=${html`<p class="muted">This account no longer exists.</p>`}
    >
      ${account?.connection ? html`<${ConnectionForm} account=${account} onDone=${onDone} />` : html`<${DeviceSignIn} account=${account} onDone=${onDone} />`}
    <//>`;
};

/**
 * The sign-in of an integration: an agent account's guided login, or a git
 * account's device flow.
 *
 * @param {{ item: any, onClose: () => void, onDone: () => void }} props - The
 * integration, and what is called when it closes and when it signed in
 * @returns {Markup} The sign-in
 */
const IntegrationSignIn = ({ item, onClose, onDone }) =>
  item.group === 'git'
    ? html`<${GitSignIn}
        id=${item.ref}
        onDone=${() => {
          onClose();
          onDone();
        }}
      />`
    : html`<${SignIn}
        account=${{ id: item.ref, label: item.name }}
        onClose=${onClose}
        onDone=${onDone}
      />`;

/**
 * A chat channel's pairing in a dialog: the channels' own pairing panel,
 * its QR code drawn by the server and kept fresh.
 *
 * @param
 * {{ item: any, onClose: () => void, onPaired: () => void }}
 * props - The channel, or null when closed, and what is called when it
 * closes and once it is paired
 * @returns {Markup} The dialog
 */
const PairingDialog = ({ item, onClose, onPaired }) =>
  html`<${Modal}
    open=${Boolean(item)}
    title=${`Pair ${item?.name ?? ''}`}
    onClose=${onClose}
    focusTitle=${true}
  >
    ${item ? html`<${PairingPanel} channelId=${item.ref} onPaired=${onPaired} />` : null}
  <//>`;

/** @param {any[]} items - Listed integrations */
const visibleGroups = items =>
  Object.keys(GROUP_TITLES).filter(name =>
    items.some(item => item.group === name)
  );

/**
 * Integrations as cards by group, with their status, what uses them, and
 * Pair, Set up, Sign in, Test and Manage; an unpaired channel pairs in a
 * dialog right here.
 *
 * @param
 * {{ list:any,items:any[],group?: string, showEmpty?:boolean, onConnect: (group: string) => void }}
 * props - One group, or every group when unset, and what opens Add
 * integration at a group's kinds
 * @returns {Markup} The panel
 */
export const IntegrationsList = props => {
  const { group, onConnect, list, items, showEmpty } = props;
  const [signing, setSigning] = useState(/** @type {any} */ (null));
  const [pairing, setPairing] = useState(/** @type {any} */ (null));
  const visible = showEmpty ? Object.keys(GROUP_TITLES) : visibleGroups(items);
  const groups = group ? [group] : visible;
  /** Reloads the list. */
  const reload = () => void list.reload();

  return html`<div class="stack">
    <${ErrorNotice} error=${list.error} retry=${list.reload} />
    <${Loaded}
      loading=${list.loading}
      skeleton=${html`<${SkeletonCard} label="Loading integrations" grid="integration-grid" />`}
      empty=${false}
      fallback=${null}
    >
      <div class=${group ? 'stack' : 'integration-groups'}>
        ${groups.map(
          name =>
            html`<section
              key=${name}
              class="stack integration-group"
              aria-label=${GROUP_TITLES[name]}
            >
              ${group ? null : html`<h2>${GROUP_TITLES[name]}</h2>`}
              <${name === 'agent' ? AgentCards : GroupCards}
                group=${name}
                items=${items.filter(item => item.group === name)}
                reload=${reload}
                onSignIn=${setSigning}
                onPair=${setPairing}
                onConnect=${onConnect}
              />
            </section>`
        )}
      </div>
    <//>
    <${Modal}
      open=${Boolean(signing)}
      title=${`Sign ${signing?.name ?? ''} in`}
      onClose=${() => setSigning(null)}
      focusTitle=${true}
    >
      ${
        signing
          ? html`<${IntegrationSignIn}
              item=${signing}
              onClose=${() => setSigning(null)}
              onDone=${reload}
            />`
          : null
      }
    <//>
    <${PairingDialog}
      item=${pairing}
      onClose=${() => setPairing(null)}
      onPaired=${reload}
    />
  </div>`;
};
