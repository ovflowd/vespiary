import { useState } from 'preact/hooks';

import { PairingPanel } from '../../components/channels/pairing-panel.mjs';
import { Modal } from '../../components/dialog.mjs';
import { EmptyIntegrationCard } from '../../components/integration-card.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { Loaded } from '../../components/ui/loaded.mjs';
import { useWindowsByAccount } from '../../components/usage-windows.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { byName } from '../../lib/integration-kinds.mjs';
import { useListActions, testCommand } from '../../lib/list-actions.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { SignIn } from '../accounts/sign-in/dialog.mjs';
import { ConnectionForm } from '../git/connection-form.mjs';
import { DeviceSignIn } from '../git/device-sign-in.mjs';
import { IntegrationItem, needsReview, testIntegration } from './card.mjs';

/** @import { Markup, Resource, UsageWindow } from '../../types.d.ts' */

/**
 * Events after which the list may have changed. An alert says that a file
 * server showed another host key.
 */
const INTEGRATION_EVENTS = [
  'changed.account',
  'changed.integration',
  'changed.project',
  'alert',
  'integration.terms',
  'git.updated',
  'source.updated',
  'runner.updated',
  'messaging.status',
  'settings.changed',
];

/** What each group's connections are, as a title or a name for none yet. */
const TITLES = /** @type {Record<string, string>} */ ({
  agent: 'Agent accounts',
  git: 'Git hosts',
  file: 'File remotes',
  ci: 'GitHub Actions runners',
  chat: 'Chat',
});

/** The accessible name of each empty group's Connect button. */
const CONNECT = /** @type {Record<string, string>} */ ({
  agent: 'Connect an agent provider',
  git: 'Connect a git host',
  file: 'Connect a file remote',
  ci: 'Connect a runner pool',
  chat: 'Connect a chat channel',
});

/**
 * Every integration, or one group's, kept fresh.
 *
 * @param {string | null} group - The group, or null for all
 * @returns {Resource<any>} The list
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
    { events: INTEGRATION_EVENTS, intervalMs: 60_000 }
  );

/**
 * @typedef {object} GroupCardsProps
 * @property {any[]} items - Its integrations
 * @property {Map<string, UsageWindow[]>} [windows] - Agent accounts' usage
 * windows, by account id
 * @property {() => void} reload - Reloads the list
 * @property {(item: any) => void} onSignIn - Opens an integration's sign-in
 * @property {(item: any) => void} onPair - Opens a chat channel's pairing
 */

/**
 * One group's integrations as cards by name.
 *
 * @param {GroupCardsProps} props - The integrations, their usage, a reload,
 * the sign-in and the pairing
 * @returns {Markup} The cards
 */
const GroupCards = ({ items, windows, ...actions }) => {
  const sorted = byName(items);
  const bulk = useListActions(
    sorted.filter(item => !needsReview(item)),
    [testCommand(testIntegration)],
    actions.reload
  );
  return html`<div class="stack">
    ${bulk.bar}
    <div class="integration-grid">
      ${sorted.map(
        item =>
          html`<${IntegrationItem}
            key=${`${item.kind}:${item.ref}`}
            check=${!needsReview(item) && bulk.check(item)}
            item=${item}
            windows=${windows?.get(item.ref)}
            ...${actions}
          />`
      )}
    </div>
  </div>`;
};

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
        account=${{ id: item.ref, label: item.name, provider: item.kind }}
        onClose=${onClose}
        onDone=${onDone}
      />`;

/**
 * An integration's sign-in in a dialog.
 *
 * @param {{ item: any, onClose: () => void, onDone: () => void }} props - The
 * integration, or null when closed, and what is called when the dialog
 * closes and when it signed in
 * @returns {Markup} The dialog
 */
export const SignInDialog = ({ item, onClose, onDone }) =>
  html`<${Modal}
    open=${Boolean(item)}
    title=${`Sign in to ${item?.name ?? ''}`}
    onClose=${onClose}
    focusTitle=${true}
  >
    ${item ? html`<${IntegrationSignIn} item=${item} onClose=${onClose} onDone=${onDone} />` : null}
  <//>`;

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

/**
 * The groups with nothing in them yet, one line each.
 *
 * @param {{ groups: string[], onConnect: (group: string) => void }} props
 * - The groups and the Connect action
 * @returns {Markup} The section
 */
const NotConnected = ({ groups, onConnect }) =>
  html`<section class="stack integration-group" aria-labelledby="not-connected">
    <h2 id="not-connected">Not connected yet</h2>
    <div class="integration-slots">
      ${groups.map(
        name =>
          html`<${EmptyIntegrationCard}
            key=${name}
            group=${name}
            name=${TITLES[name]}
            label=${CONNECT[name]}
            onConnect=${() => onConnect(name)}
          />`
      )}
    </div>
  </section>`;

/**
 * Integrations as cards by group, with their status, what uses them, and
 * their actions; an unpaired channel pairs in a dialog right here. The groups
 * without any come last, one line each.
 *
 * @param
 * {{ list:any,items:any[],groups:string[], onConnect: (group: string) => void }}
 * props - Visible groups, their connections and the Connect action
 * @returns {Markup} The panel
 */
export const IntegrationsList = ({ groups, onConnect, list, items }) => {
  const [signing, setSigning] = useState(/** @type {any} */ (null));
  const [pairing, setPairing] = useState(/** @type {any} */ (null));
  /** Reloads the list.
   * @returns {void} Undefined after starting the reload
   */
  const reload = () => void list.reload();
  /**
   * @param {string} group - The group
   * @returns {typeof items} Installed entries in the requested integration
   * group
   */
  const of = group => items.filter(item => item.group === group);
  const connected = groups.filter(group => of(group).length > 0);
  const missing = groups.filter(group => of(group).length === 0);

  return html`<div class="stack installed">
    <${ErrorNotice} error=${list.error} retry=${list.reload} />
    <${Loaded}
      loading=${list.loading}
      skeleton=${html`<${SkeletonCard} label="Loading integrations" grid="integration-grid" />`}
      empty=${false}
      fallback=${null}
    >
      ${
        connected.length > 0 &&
        html`<div class="integration-groups">
          ${connected.map(
            name =>
              html`<section
                key=${name}
                class="stack integration-group"
                aria-label=${TITLES[name]}
              >
                <h2>${TITLES[name]}</h2>
                <${name === 'agent' ? AgentCards : GroupCards}
                  items=${of(name)}
                  reload=${reload}
                  onSignIn=${setSigning}
                  onPair=${setPairing}
                />
              </section>`
          )}
        </div>`
      }
      ${missing.length > 0 && html`<${NotConnected} groups=${missing} onConnect=${onConnect} />`}
    <//>
    <${SignInDialog}
      item=${signing}
      onClose=${() => setSigning(null)}
      onDone=${reload}
    />
    <${PairingDialog}
      item=${pairing}
      onClose=${() => setPairing(null)}
      onPaired=${reload}
    />
  </div>`;
};
