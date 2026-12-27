import { signal as observable } from '@preact/signals';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';

import { toggleChat } from '../lib/chat/preferences.mjs';
import { chatOpen, inboxOpen as open } from '../lib/chat/state.mjs';
import { html } from '../lib/html.mjs';
import { useInboxSelection } from '../lib/inbox-selection.mjs';
import { useFeed } from '../lib/notification-feed.mjs';
import { IconButton } from './buttons/icon-button.mjs';
import { dockButton, useNarrow, useDockTransition } from './chat/dock.mjs';
import { Icon } from './icons.mjs';
import {
  DeliveryLink,
  NotificationToolbar,
  PanelHeader,
  useFilters,
} from './notification-controls.mjs';
import { alertSummary, Row, useInboxProjects } from './notification-rows.mjs';
import { PagingFooter } from './paging.mjs';
import { SideSheet } from './side-sheet.mjs';
import { SkeletonRow } from './skeleton.mjs';
import { pendingReviews } from './terms.mjs';
import { ACTIONS_COLUMN, DataTable, SELECT_COLUMN } from './ui/data-table.mjs';
import { ErrorNotice } from './ui/error-notice.mjs';

/** @import { Pages } from '../lib/bulk.mjs' */
/** @import { Target } from './ci.mjs' */
/** @import {Markup} from '../types.d.ts' */
/** @typedef {{key:string,title:string,detail:string,at:number,path:string}} Line */
/** @typedef {Line & {ci?:Target,account?:{authKind:string,provider:string,lastErrorClass?:string,cooldownUntil?:number},requestedBy?:string,requesterPersonId?:string,kind:string,severity:string,state?:string,projectId?:string,projectName?:string,personId?:string,personName?:string,read:boolean,review?:unknown,actionable?:boolean,occurrences?:number,summary?:string,history?:Line[]}} Entry */
/** @typedef {(action:string,key?:string|string[],read?:boolean)=>unknown} Change */
export const notificationTotals = observable({
  count: 0,
  critical: 0,
  activityUnread: false,
});
let opener = /** @type {HTMLElement|null} */ (null);

/** @param {Event} [event] - Bell click or keyboard shortcut */
const toggle = event => {
  if (!open.value) {
    const target =
      event?.currentTarget instanceof HTMLElement
        ? event.currentTarget
        : document.activeElement;
    opener = target instanceof HTMLElement ? target : null;
    toggleChat(false);
  }
  open.value = !open.value;
};

/**
 * Display the number of outstanding actions, or without one a dot for unread
 * activity.
 * @returns {Markup} Bell
 */
export const Bell = () => {
  const { count, critical, activityUnread } = notificationTotals.value;
  const label = `Notifications, ${count} need attention${activityUnread ? ', unread activity' : ''}`;
  return html`<${IconButton}
    class="inbox-bell"
    label=${label}
    tooltip=${!open.value && label}
    expanded=${open.value}
    aria-keyshortcuts="Alt+N"
    data-tone=${critical ? 'critical' : (count && 'warning') || ''}
    onClick=${toggle}
  >
    <${Icon} name="bell" />
    ${count ? html`<span class="count" aria-hidden="true">${count}</span>` : null}
    ${!count && activityUnread && html`<span class="inbox-dot" aria-hidden="true"></span>`}
  <//>`;
};

/** @param {number} at - Event instant
 * @returns {string} Local calendar day */
const day = at => {
  const date = new Date(at);
  const today = new Date();
  if (date.toDateString() === today.toDateString()) {
    return 'Today';
  }
  today.setDate(today.getDate() - 1);
  return date.toDateString() === today.toDateString() ? 'Yesterday' : 'Earlier';
};

/** @param {{items:Entry[],change:Change,count?:number,pages?:Pages<Entry>}} props - Visible rows and priority total
 * @returns {Markup} Priority notices and recent activity */
export const Inbox = ({ items, change, count, pages }) => {
  const bulk = useInboxSelection(
    pages ?? items.filter(row => !row.review),
    change,
    row => alertSummary(row) ?? row.title
  );
  const byId = useInboxProjects(items);
  const attention = items.filter(row => row.actionable);
  const buckets = Map.groupBy(
    items.filter(row => !row.actionable),
    row => day(row.at)
  );
  /** @param {Entry[]} rows - Notices in one section
   * @param {string} caption - Section name
   * @returns {Markup} Notification table */
  const table = (rows, caption) =>
    html`<${DataTable}
      class="card flush table-wrap inbox-list"
      caption=${caption}
      columns=${[bulk.active ? SELECT_COLUMN : null, { label: 'Status', class: 'inbox-status' }, 'Notification', ACTIONS_COLUMN]}
    >
      ${rows.map(row => html`<${Row} active=${bulk.active} check=${bulk.check(row)} key=${row.key} row=${row} project=${row.projectId && byId.get(row.projectId)} change=${change} />`)}
    <//>`;
  return html`${bulk.bar}
    <section class="inbox-section inbox-attention" aria-label="Needs attention">
      <h3 tabindex="-1">
        Needs attention
        <span class="count"
          >${count ?? attention.filter(row => !row.read).length}</span
        >
      </h3>
      ${
        attention.length
          ? table(attention, 'Needs attention')
          : html`<p class="muted inbox-empty">Nothing needs your attention.</p>`
      }
    </section>
    <section class="inbox-section" aria-label="Activity">
      <h3>Activity</h3>
      ${
        buckets.size
          ? [...buckets].map(
              ([label, rows]) =>
                html`<div key=${label}>
                  <h4 class="inbox-day">${label}</h4>
                  ${table(rows, label)}
                </div>`
            )
          : html`<p class="muted inbox-empty">No recent activity.</p>`
      }
    </section>`;
};

/** @param {any} data - Latest totals
 * @param {{current:HTMLDivElement|null}} list - Scroll container
 * @returns {string} Text for the polite region */
const useAnnouncements = (data, list) => {
  const latest = useRef(/** @type {number|null} */ (null));
  const [announcement, announce] = useState('');
  useLayoutEffect(() => {
    if (!data) {
      return;
    }
    pendingReviews.value = data.reviews ?? [];
    notificationTotals.value = {
      count: data.count ?? 0,
      critical: data.critical ?? 0,
      activityUnread: data.activityUnread ?? false,
    };
    if (
      latest.current !== null &&
      data.latestAt > latest.current &&
      data.unread &&
      !list.current?.scrollTop
    ) {
      announce(`New notifications. ${data.unread} unread.`);
    }
    latest.current = data.latestAt ?? 0;
  }, [data]);

  return announcement;
};

/** @param {boolean} narrow - Mobile dialog
 * @param {{current:HTMLElement|null}} slot - Dock */
const useShortcuts = (narrow, slot) => {
  const visible = open.value;
  useEffect(() => {
    /** @param {KeyboardEvent} event - Global shortcut */
    const shortcut = event => {
      if (
        event.defaultPrevented ||
        document.querySelector('dialog[open]:not(.chat-sheet)')
      ) {
        return;
      }
      if (event.altKey && event.key.toLowerCase() === 'n') {
        event.preventDefault();
        toggle(event);
      } else if (event.key === 'Escape' && open.peek()) {
        event.preventDefault();
        open.value = false;
      }
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [narrow]);
  useEffect(
    () => () => {
      open.value = false;
      pendingReviews.value = [];
      notificationTotals.value = {
        count: 0,
        critical: 0,
        activityUnread: false,
      };
    },
    []
  );
  useEffect(() => {
    if (!visible) {
      return undefined;
    }
    const trigger = opener;
    const frame = requestAnimationFrame(() => {
      if (!slot.current?.contains(document.activeElement)) {
        slot.current?.querySelector('button')?.focus();
      }
    });
    return () => {
      cancelAnimationFrame(frame);
      if (!chatOpen.peek()) {
        const target = trigger?.isConnected
          ? trigger
          : dockButton('.inbox-bell');
        target?.focus({ preventScroll: true });
      }
    };
  }, [visible, narrow]);
};

/** @returns {Markup} Bell subscription and temporary dock */
export const Notifications = () => {
  const narrow = useNarrow();
  const visible = open.value;
  const slot = useRef(/** @type {HTMLElement|null} */ (null));
  const list = useRef(/** @type {HTMLDivElement|null} */ (null));
  const mounted = useDockTransition(visible, narrow, slot);
  const controls = useFilters();
  const { data, error, reload, items, paging, change, pages } = useFeed(
    controls.filters
  );
  const announcement = useAnnouncements(data, list);
  useShortcuts(narrow, slot);
  const live = html`<span class="sr-only" aria-live="polite"
    >${announcement}</span
  >`;
  if (!visible && (chatOpen.value || narrow || !mounted)) {
    return live;
  }
  const title = 'Notifications';
  const body = html`<div class="inbox">
    <${NotificationToolbar}
      controls=${controls}
      data=${data}
      change=${change}
    />
    <div class="inbox-scroll" ref=${list}>
      <${ErrorNotice} error=${error} retry=${reload} />
      ${data ? html`<${Inbox} key=${String(visible) + controls.filters} pages=${pages} items=${items} change=${change} count=${data.count} />${paging.next && html`<${PagingFooter} paging=${paging} />`}` : !error && html`<${SkeletonRow} label="Loading notifications" />`}
    </div>
  </div>`;
  return html`${live}<${SideSheet}
      side="left"
      narrow=${narrow}
      open=${visible}
      title=${title}
      onClose=${toggle}
      actions=${narrow ? html`<${DeliveryLink} />` : undefined}
      focusClose
      slot=${slot}
      dockClass="inbox-panel"
    >
      ${!narrow && html`<${PanelHeader} title=${title} close=${toggle} />`}
      ${body}
    <//>`;
};
