import { signal as observable } from '@preact/signals';
import { Fragment } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { chatOpen, inboxOpen as open, toggleChat } from '../lib/chat.mjs';
import { ago } from '../lib/format.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { href } from '../lib/router.mjs';
import { toastError } from '../lib/toast.mjs';
import { SingleView } from '../pages/approvals/single.mjs';
import { ReplyForm } from '../pages/requests/request-detail.mjs';
import { requestUpdate } from '../pages/updates/update-rows.mjs';
import { ActionButton } from './buttons.mjs';
import { dockButton, useNarrow, useDockTransition } from './chat/dock.mjs';
import { Modal } from './dialog.mjs';
import { Icon } from './icons.mjs';
import { inlineMarkdown } from './markdown.mjs';
import {
  icons,
  Delivery,
  NotificationToolbar,
  PanelHeader,
  Occurrences,
  useFilters,
} from './notification-controls.mjs';
import { PagingFooter, useOlderPages } from './paging.mjs';
import { Skeleton } from './skeleton.mjs';
import { ErrorNotice } from './ui.mjs';

/** @import {ReplyDrafts} from '../pages/requests/request-detail.mjs' */
/** @import {Markup} from '../types.d.ts' */
/** @typedef {{key:string,title:string,detail:string,at:number,path:string}} Line */
/** @typedef {Line & {kind:string,severity:string,ref?:string,read:boolean,actionable?:boolean,occurrences?:number,summary?:string,history?:Line[],update?:any}} Entry */
/** @typedef {(action:string,key?:string)=>void} Change */
const totals = observable({ count: 0, critical: 0 });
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
 * Display only the number of outstanding actions.
 * @returns {Markup} Bell
 */
export const Bell = () => {
  const { count, critical } = totals.value;
  return html`<button
    class="ghost small inbox-bell"
    aria-label=${`Notifications, ${count} need action`}
    aria-expanded=${open.value}
    aria-keyshortcuts="Alt+N"
    data-tone=${critical ? 'critical' : (count && 'warning') || ''}
    onClick=${toggle}
  >
    <${Icon} name="bell" />${count || null}
  </button>`;
};

/**
 * @param {{row:Entry,change:Change,drafts?:ReplyDrafts}} props - Notice, state writer and inbox drafts
 * @returns {Markup} A single destination with independent controls
 */
const Row = ({ row, change, drafts }) => {
  const [review, setReview] = useState(false);
  const [expanded, expand] = useState(false);
  const reply = row.path.startsWith('/requests/') && isAdmin();
  /** Follow the target even when saving the read state fails. */
  const visit = () => {
    if (!row.read) {
      change('read', row.key);
    }
    open.value = false;
  };
  return html`<li class="inbox-row" data-read=${String(row.read)}>
    <span class="inbox-symbol" data-tone=${row.severity}
      ><${Icon} name=${icons[row.kind] ?? 'bell'}
    /></span>
    <div class="inbox-copy">
      <div class="inbox-line">
        <a href=${href(row.path)} onClick=${visit}
          ><span class="sr-only"
            >${row.read ? 'Read' : 'Unread'}, ${row.severity}, ${row.kind}. </span
          >${inlineMarkdown(row.title)}</a
        >
        <time
          title=${new Date(row.at).toLocaleString()}
          datetime=${new Date(row.at).toISOString()}
          >${ago(row.at)}</time
        >
      </div>
      ${expanded ? html`<div class="break-anywhere">${inlineMarkdown(row.detail)}</div>` : html`<p>${inlineMarkdown(row.detail)}</p>`}
      <div key="controls" class="inbox-buttons">
        <${Occurrences} row=${row} expanded=${expanded} expand=${expand} />
        ${row.actionable && (row.ref || reply ? html`<button class="small" aria-expanded=${review} onClick=${() => setReview(!review)}>${reply ? 'Reply' : 'Review'}</button>` : html`<a class="small" href=${href(row.path)} onClick=${visit}>${row.kind === 'account' ? 'Sign in' : 'Open'}</a>`)}
        ${row.update && isAdmin() && html`<${ActionButton} class="small" onClick=${() => requestUpdate(row.update.node, row.update.item)}>Update<//>`}
        <${More} row=${row} change=${change} />
      </div>
    </div>
    <${History} row=${row} expanded=${expanded} visit=${visit} />
    ${review && html`<div class="inbox-review">${reply ? html`<${ReplyForm} id=${row.path.split('/').at(-1)} drafts=${drafts} onSent=${() => setReview(false)} />` : html`<${SingleView} reference=${row.ref} />`}</div>`}
  </li>`;
};

/** @param {{row:Entry,expanded:boolean,visit:()=>void}} props - Activity group
 * @returns {Markup} Earlier posts with their own destinations */
const History = ({ row, expanded, visit }) =>
  expanded &&
  row.history &&
  html`<ul class="inbox-review break-anywhere" aria-label="Earlier activity">
    ${row.history.map(
      line =>
        html`<li key=${line.key}>
          <a href=${href(line.path)} onClick=${visit}
            >${inlineMarkdown(line.title)}</a
          >
          <time datetime=${new Date(line.at).toISOString()}
            >${ago(line.at)}</time
          >
          <div>${inlineMarkdown(line.detail)}</div>
        </li>`
    )}
  </ul>`;

/** @param {number} at - Event instant
 * @returns {string} Local calendar day */
const day = at => {
  const date = new Date(at);
  const today = new Date();
  if (date.toDateString() === today.toDateString()) {
    return 'Today';
  }
  today.setDate(today.getDate() - 1);
  return date.toDateString() === today.toDateString()
    ? 'Yesterday'
    : date.toLocaleDateString(undefined, { dateStyle: 'medium' });
};

/** @param {{items:Entry[],change:Change,drafts?:ReplyDrafts}} props - Visible rows and inbox drafts
 * @returns {Markup} Newest first */
export const Inbox = ({ items, change, drafts }) => {
  return items.length
    ? html`<ul class="inbox-list" role="list" aria-label="Notification feed">
        ${items.map((row, i) => html`<${Fragment} key=${row.key}>${(!i || day(items[i - 1].at) !== day(row.at)) && html`<li role="presentation" class="inbox-day">${day(row.at)}</li>`}<${Row} row=${row} change=${change} drafts=${drafts} /><//>`)}
      </ul>`
    : html`<p class="muted inbox-empty">You're all caught up here.</p>`;
};

/** @param {string} query - Applied filters
 * @param {string} cursor - Start offset
 * @param {AbortSignal} signal - Request lifetime
 * @returns Personal feed and totals */
const read = async (query, cursor, signal) => {
  const data = await api.get(
    `/notifications?limit=${open.peek() ? 30 : 1}&cursor=${cursor || 0}${query}`,
    { signal }
  );
  return {
    ...data,
    items: (data.items ?? []).map((/** @type {Entry} */ row) => ({
      ...row,
      id: row.key,
    })),
    next: !data.next ? null : String(data.next),
  };
};

/** @param {string} filters - Query parameters
 * @returns Data and paging controls */
const useFeed = filters => {
  const visible = open.value;
  const { data, error, reload } = useResource(
    signal => read(filters, '', signal),
    [visible, filters],
    {
      events: [
        'approval.*',
        'job.*',
        'request.*',
        'alert',
        'webchat.message',
        'node.*',
        'orchestrator.state',
        'settings.changed',
      ],
      debounceMs: 1000,
      intervalMs: 60000,
    }
  );
  const { items, paging } = useOlderPages(
    data ?? filters,
    data,
    (cursor, signal) => read(filters, cursor, signal)
  );
  /** @param {string} action - Personal change
   * @param {string} [key] - Notice or kind */
  const change = async (action, key) => {
    try {
      await api.post(
        '/notifications',
        action === 'mute' || action === 'unmute'
          ? { action, kind: key }
          : { action, key }
      );
      await reload();
    } catch (err) {
      toastError(err);
    }
  };

  return { data, error, reload, items, paging, change };
};

/** @param {any} data - Latest totals
 * @param {{current:HTMLDivElement|null}} list - Scroll container
 * @returns Text for the polite region */
const useAnnouncements = (data, list) => {
  const latest = useRef(/** @type {number|null} */ (null));
  const [announcement, announce] = useState('');
  useEffect(() => {
    if (!data) {
      return;
    }
    totals.value = { count: data.count ?? 0, critical: data.critical ?? 0 };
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
 * @param {{current:HTMLElement|null}} slot - Dock
 * @returns Dialog controls */
const useShortcuts = (narrow, slot) => {
  const visible = open.value;
  const [settings, setSettings] = useState(false);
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
      totals.value = { count: 0, critical: 0 };
    },
    []
  );
  useEffect(() => {
    if (!visible) {
      setSettings(false);
      return undefined;
    }
    const trigger = opener;
    const frame = requestAnimationFrame(() =>
      slot.current?.querySelector('button')?.focus()
    );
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

  return { settings, setSettings };
};

/** @returns {Markup} Bell subscription and temporary dock */
export const Notifications = () => {
  const narrow = useNarrow();
  const visible = open.value;
  const slot = useRef(/** @type {HTMLElement|null} */ (null));
  const list = useRef(/** @type {HTMLDivElement|null} */ (null));
  const mounted = useDockTransition(visible, narrow, slot);
  // A late reply from a closed inbox must never update the next session.
  const drafts = useMemo(
    () => (visible ? /** @type {ReplyDrafts} */ (new Map()) : undefined),
    [visible]
  );

  const controls = useFilters();
  const { data, error, reload, items, paging, change } = useFeed(
    controls.filters
  );
  const announcement = useAnnouncements(data, list);
  const { settings, setSettings } = useShortcuts(narrow, slot);
  const live = html`<span class="sr-only" aria-live="polite"
    >${announcement}</span
  >`;
  if (!visible && (chatOpen.value || narrow || !mounted)) {
    return live;
  }
  const title = `Notifications (${data?.unread ?? 0})`;
  const body = html`<div class="inbox">
    <${NotificationToolbar}
      controls=${controls}
      data=${data}
      change=${change}
      setSettings=${setSettings}
    />
    <div class="inbox-scroll" ref=${list}>
      <${ErrorNotice} error=${error} retry=${reload} />
      ${data ? html`<${Inbox} items=${items} change=${change} drafts=${drafts} />${paging.next && html`<${PagingFooter} paging=${paging} />`}` : !error && html`<${Skeleton} />`}
    </div>
    ${settings && data && html`<${Modal} open title="Delivery settings" onClose=${() => setSettings(false)}><${Delivery} ...${data} reload=${reload} close=${() => setSettings(false)} /><//>`}
  </div>`;
  return html`${live}${
    narrow
      ? html`<${Modal}
          open
          focusClose
          title=${title}
          class="chat-sheet"
          onClose=${toggle}
          >${body}<//
        >`
      : html`<div
          class="chat-slot"
          ref=${slot}
          inert=${!visible}
          data-open=${String(visible)}
        >
          <aside class="chat-dock inbox-panel" aria-label="Notifications">
            <${PanelHeader} title=${title} close=${toggle} />
            ${body}
          </aside>
        </div>`
  }`;
};

/** @param {{row:Entry,change:Change}} props - Personal controls
 * @returns {Markup} Native action menu */
const More = ({ row, change }) => html`
  <select
    class="inbox-more"
    aria-label=${`More options for ${row.title}`}
    onChange=${(/** @type {Event} */ event) => {
      const menu = /** @type {HTMLSelectElement} */ (event.currentTarget);
      change(menu.value, menu.value === 'mute' ? row.kind : row.key);
      menu.value = '';
    }}
  >
    <option value="" disabled selected>•••</option>
    <option value=${row.read ? 'unread' : 'read'}>
      ${row.read ? 'Mark unread' : 'Mark read'}
    </option>
    <option value="mute">Mute this kind</option>
    <option value="1h">Snooze 1h</option>
    <option value="1d">Snooze 1d</option>
    <option value="dismiss">Dismiss</option>
  </select>
`;
