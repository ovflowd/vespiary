import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { inboxOpen as open } from '../lib/chat/state.mjs';
import { html } from '../lib/html.mjs';
import { href } from '../lib/router.mjs';
import { useDebounced } from '../lib/use-poll.mjs';
import { IconButton } from './buttons/icon-button.mjs';
import { Icon } from './icons.mjs';
import { Tooltip } from './tooltip.mjs';
/** @import { Dispatch, StateUpdater } from 'preact/hooks' */
/** @import { RefObject } from 'preact' */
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

/**
 * Filter values and controls
 * @returns {{ selecting: boolean; setSelecting: Dispatch<StateUpdater<boolean>>; filters: string; kind: string; setKind: Dispatch<StateUpdater<string>>; severity: string; setSeverity: Dispatch<StateUpdater<string>>; actions: boolean; setActions: Dispatch<StateUpdater<boolean>>; unread: boolean; setUnread: Dispatch<StateUpdater<boolean>>; query: string; search: Dispatch<StateUpdater<string>>; searching: boolean; setSearching: Dispatch<StateUpdater<boolean>> }} The selecting, set selecting, filters and kind.
 */
export const useFilters = () => {
  const [selecting, setSelecting] = useState(false);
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
    selecting,
    setSelecting,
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
    <div class="inbox-buttons control-row" data-size="small">
      <button
        class="small"
        aria-pressed=${controls.selecting}
        onClick=${() => controls.setSelecting(!controls.selecting)}
      >
        Select
      </button>
      <button
        class="small ghost"
        disabled=${!data?.unread}
        onClick=${() => change('readAll')}
      >
        Mark all read
      </button>
      <${IconButton}
        label="Search notifications"
        aria-expanded=${searching}
        onClick=${() => {
          setSearching(!searching);
          search('');
        }}
        icon="search"
      />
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
    <div class="inbox-buttons control-row" data-size="small">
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

/**
 * Keep the filter disclosure inside the sheet's keyboard handling.
 * @returns {{ shown: boolean; show: Dispatch<StateUpdater<boolean>>; trigger: RefObject<HTMLButtonElement | null>; panel: RefObject<HTMLDivElement | null> }} The shown, show, trigger and panel.
 */
const useFilterPanel = () => {
  const [shown, show] = useState(false);
  const trigger = useRef(/** @type {HTMLButtonElement|null} */ (null));
  const panel = useRef(/** @type {HTMLDivElement|null} */ (null));
  useLayoutEffect(() => {
    if (!shown) {
      return undefined;
    }
    panel.current?.querySelector('select')?.focus();
    /** @param {MouseEvent|KeyboardEvent} event - Outside activation or Escape */
    const close = event => {
      if (event instanceof KeyboardEvent) {
        if (event.key !== 'Escape') {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        trigger.current?.focus({ preventScroll: true });
      } else if (
        event.target instanceof Node &&
        (trigger.current?.contains(event.target) ||
          panel.current?.contains(event.target))
      ) {
        return;
      }
      show(false);
    };
    document.addEventListener('click', close, true);
    document.addEventListener('keydown', close, true);
    return () => {
      document.removeEventListener('click', close, true);
      document.removeEventListener('keydown', close, true);
    };
  }, [shown]);
  return { shown, show, trigger, panel };
};

/** @param {{controls:ReturnType<typeof useFilters>,data:any,change:Change}} props - Filter menu
 * @returns {Markup} Kind and severity filters */
const Filter = ({ controls, data, change }) => {
  const { kind, setKind, severity, setSeverity } = controls;
  const { shown, show, trigger, panel } = useFilterPanel();
  return html`
    <button
      ref=${trigger}
      class="small ghost inbox-filter"
      aria-label="Filter"
      aria-expanded=${shown}
      onClick=${() => show(!shown)}
    >
      <${Icon} name="filter" /> Filter${kind || severity ? ' •' : ''}
    </button>
    ${
      shown &&
      html`<div ref=${panel} class="stack inbox-filters">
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
      </div>`
    }
  `;
};

/** @param {{title:string,close:()=>void}} props - Heading with unread count
 * @returns {Markup} Desktop header */
export const PanelHeader = ({ title, close }) => html`
  <header class="chat-header">
    <h2>${title}</h2>
    <${DeliveryLink} />
    <${IconButton}
      label="Close notifications"
      consumeEscape=${false}
      onClick=${close}
      icon="close"
    />
  </header>
`;

/** @param {{row:{occurrences?:number}}} props - Notification
 * @returns {Markup} Repeated alert count */
export const Occurrences = ({ row }) =>
  (row.occurrences ?? 1) > 1 &&
  html`<span class="count">×${row.occurrences}</span>`;
