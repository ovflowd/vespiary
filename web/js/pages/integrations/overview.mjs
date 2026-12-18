import { useState } from 'preact/hooks';

import { Modal } from '../../components/dialog.mjs';
import {
  Card,
  CliHint,
  Empty,
  ErrorNotice,
  Loaded,
} from '../../components/ui.mjs';
import { useWindowsByAccount } from '../../components/usage-windows.mjs';
import { api } from '../../lib/api.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { href } from '../../lib/router.mjs';
import { SignIn } from '../accounts/sign-in.mjs';
import { DeviceSignIn } from '../git/device-sign-in.mjs';
import { IntegrationItem } from './card.mjs';
import { GROUP_TITLES, sectionOf, sectionPath } from './sections.mjs';

/** @import { Markup, UsageWindow } from '../../types.d.ts' */

/** Events after which the list may have changed. */
export const INTEGRATION_EVENTS = [
  'git.updated',
  'source.updated',
  'runner.updated',
  'messaging.status',
  'settings.changed',
];

const EMPTY_TEXT = /** @type {Record<string, string>} */ ({
  agent: 'No provider accounts or local models yet.',
  git: 'No git accounts: jobs use the daemon user’s own git credentials.',
  file: 'No SFTP, SCP or Samba remotes.',
  ci: 'No GitHub Actions runner pools.',
  chat: 'No chat channels.',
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
    { events: INTEGRATION_EVENTS }
  );

/**
 * @typedef {object} GroupCardsProps
 * @property {string} group - The group
 * @property {any[]} items - Its integrations
 * @property {Map<string, UsageWindow[]>} [windows] - Agent accounts' usage
 * windows, by account id
 * @property {() => void} reload - Reloads the list
 * @property {(item: any) => void} onSignIn - Opens an integration's sign-in
 */

/**
 * One group's integrations as cards, or a line saying there are none.
 *
 * @param {GroupCardsProps} props - The group, its integrations, their usage,
 * a reload and the sign-in
 * @returns {Markup} The cards
 */
const GroupCards = ({ group, items, windows, reload, onSignIn }) =>
  items.length === 0
    ? html`<p class="muted">
        ${`${EMPTY_TEXT[group]} `}<a href=${href(sectionPath(sectionOf(group)))}
          >Connect one</a
        >
      </p>`
    : html`<div class="integration-grid">
        ${items.map(item => html`<${IntegrationItem} item=${item} windows=${windows?.get(item.ref)} reload=${reload} onSignIn=${onSignIn} />`)}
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
 * Signs a device sign-in git account in again, with its host and client id
 * filled in.
 *
 * @param {{ id: string, onDone: () => void }} props - The account id, and
 * what is called when finished
 * @returns {Markup} The sign-in
 */
const GitSignIn = ({ id, onDone }) => {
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
      empty=${!account}
      fallback=${html`<p class="muted">This account no longer exists.</p>`}
    >
      <${DeviceSignIn} account=${account} onDone=${onDone} />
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
 * Integrations as cards by group, with their status, what uses them, and
 * Sign in, Test and Disconnect.
 *
 * @param {{ group?: string }} props - One group, or every group when unset
 * @returns {Markup} The panel
 */
export const IntegrationsList = ({ group }) => {
  const list = useIntegrations(group ?? null);
  const [signing, setSigning] = useState(/** @type {any} */ (null));
  /** @type {any[]} */
  const items = list.data?.integrations ?? [];
  const groups = group ? [group] : Object.keys(GROUP_TITLES);
  /** Reloads the list. */
  const reload = () => void list.reload();

  return html`<div class="stack">
    <${ErrorNotice} error=${list.error} retry=${list.reload} />
    <${Loaded}
      loading=${list.loading}
      empty=${false}
      fallback=${html`<${Card}><${Empty} title="No integrations" /><//>`}
    >
      ${groups.map(
        name =>
          html`<section class="stack" aria-label=${GROUP_TITLES[name]}>
            ${group ? null : html`<h2>${GROUP_TITLES[name]}</h2>`}
            <${name === 'agent' ? AgentCards : GroupCards}
              group=${name}
              items=${items.filter(item => item.group === name)}
              reload=${reload}
              onSignIn=${setSigning}
            />
          </section>`
      )}
    <//>
    <${CliHint} cli="vespiary integrations ls" />
    <${Modal}
      open=${Boolean(signing)}
      title=${`Sign ${signing?.name ?? ''} in`}
      onClose=${() => setSigning(null)}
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
  </div>`;
};
