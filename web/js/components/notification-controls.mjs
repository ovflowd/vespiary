import { useState } from 'preact/hooks';

import { inboxOpen as open } from '../lib/chat.mjs';
import { useDebounced } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { href } from '../lib/router.mjs';
import { Icon } from './icons.mjs';
import { Tooltip } from './tooltip.mjs';
/** @import {Markup} from '../types.d.ts' */
/** @typedef {(action:string,key?:string)=>void} Change */
/** @type {Record<string,string>} */
export const icons = {
  job: 'queue',
  approval: 'approvals',
  request: 'requests',
  node: 'nodes',
  doctor: 'settings',
  activity: 'clock',
  terms: 'approvals',
  ci: 'queue',
  account: 'accounts',
  update: 'updates',
  security: 'updates',
};

const kinds = [...Object.keys(icons), 'alert', 'store'];
/** @returns {Markup} Personal delivery preferences */
export const DeliveryLink = () =>
  html`<${Tooltip} content="Delivery settings" toggleOnClick=${false}
    ><a
      class="small ghost icon button"
      href=${href('/profile/notifications')}
      aria-label="Delivery settings"
      onClick=${() => {
        open.value = false;
      }}
    >
      <${Icon} name="settings" /></a
  ><//>`;

/** @returns Filter values and controls */
export const useFilters = () => {
  const [searching, setSearching] = useState(false);
  const [query, search] = useState('');
  const [kind, setKind] = useState('');
  const [severity, setSeverity] = useState('');
  const [actions, setActions] = useState(false);
  const [unread, setUnread] = useState(false);
  const term = useDebounced(query, 200);
  const filters = open.value
    ? Object.entries({
        kind,
        severity,
        query: term,
        actions: actions ? '1' : '',
        unread: unread ? '1' : '',
      })
        .filter(([, v]) => v)
        .map(([k, v]) => `&${k}=${encodeURIComponent(v)}`)
        .join('')
    : '';

  return {
    filters,
    kind,
    setKind,
    severity,
    setSeverity,
    actions,
    setActions,
    unread,
    setUnread,
    query,
    search,
    searching,
    setSearching,
  };
};

/** @param {{controls:ReturnType<typeof useFilters>,data:any,change:Change}} props - Toolbar
 * @returns {Markup} Feed controls */
export const NotificationToolbar = ({ controls, data, change }) => {
  const { query, search, searching, setSearching } = controls;
  return html`
    <div class="inbox-buttons">
      <button
        class="small ghost"
        disabled=${!data?.unread}
        onClick=${() => change('readAll')}
      >
        Mark all read
      </button>
      <button
        class="small ghost icon"
        aria-label="Search notifications"
        aria-expanded=${searching}
        onClick=${() => {
          setSearching(!searching);
          search('');
        }}
      >
        <${Icon} name="search" />
      </button>
      <${Filter} controls=${controls} data=${data} change=${change} />
    </div>
    ${searching && html`<input type="search" autofocus maxlength="200" placeholder="Search notifications" aria-label="Search notifications" value=${query} onInput=${(/** @type {any} */ e) => search(e.target.value)} />`}
    <${Tabs} controls=${controls} />
  `;
};
/** @param {{controls:ReturnType<typeof useFilters>}} props - Active view
 * @returns {Markup} Action and read filters */
const Tabs = ({ controls }) => {
  const { actions, setActions, unread, setUnread } = controls;
  return html`
    <div class="inbox-buttons">
      <button
        class="small"
        aria-pressed=${!actions}
        onClick=${() => setActions(false)}
      >
        All
      </button>
      <button
        class="small"
        aria-pressed=${actions}
        onClick=${() => setActions(true)}
      >
        Needs action
      </button>
      <label
        ><input
          type="checkbox"
          checked=${unread}
          onChange=${() => setUnread(!unread)}
        />
        Unread only</label
      >
    </div>
  `;
};

/** @param {{controls:ReturnType<typeof useFilters>,data:any,change:Change}} props - Filter menu
 * @returns {Markup} Kind and severity filters */
const Filter = ({ controls, data, change }) => {
  const { kind, setKind, severity, setSeverity } = controls;
  return html`
    <details class="inbox-filter">
      <${Tooltip} content="Filter" toggleOnClick=${false}
        ><summary aria-label="Filter">
          <${Icon} name="filter" /> Filter${kind || severity ? ' •' : ''}
        </summary><//
      >
      <div class="stack">
        <select
          aria-label="Kind"
          value=${kind}
          onChange=${(/** @type {any} */ e) => setKind(e.target.value)}
        >
          <option value="">All kinds</option>
          ${kinds.map(k => html`<option>${k}</option>`)}
        </select>
        <select
          aria-label="Severity"
          value=${severity}
          onChange=${(/** @type {any} */ e) => setSeverity(e.target.value)}
        >
          <option value="">All severities</option>
          ${['critical', 'error', 'warning', 'success', 'info'].map(k => html`<option>${k}</option>`)}
        </select>
        ${data?.muted?.map((/** @type {string} */ k) => html`<button class="small" onClick=${() => change('unmute', k)}>Unmute ${k}</button>`)}
      </div>
    </details>
  `;
};

/** @param {{title:string,close:()=>void}} props - Heading with unread count
 * @returns {Markup} Desktop header */
export const PanelHeader = ({ title, close }) => html`
  <header class="chat-header">
    <h2>${title}</h2>
    <${DeliveryLink} />
    <button
      class="small icon ghost"
      aria-label="Close notifications"
      onClick=${close}
    >
      <${Icon} name="close" />
    </button>
  </header>
`;

/** @param {{row:{history?:unknown[],summary?:string,occurrences?:number,at:number,detail:string,kind:string},expanded:boolean,expand:(value:boolean)=>void}} props - Group controls
 * @returns {Markup} Activity disclosure or repeated alert count */
export const Occurrences = ({ row, expanded, expand }) =>
  row.history?.length
    ? html`<button
        class="small ghost"
        aria-expanded=${expanded}
        onClick=${() => expand(!expanded)}
      >
        ${row.summary ?? (expanded ? 'Show less' : 'Show more')}
      </button>`
    : (row.occurrences ?? 1) > 1 &&
      html`<span class="count">×${row.occurrences}</span>`;
