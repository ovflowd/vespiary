import { signal as observable } from '@preact/signals';
import { useEffect, useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { ago } from '../lib/format.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { href } from '../lib/router.mjs';
import { toastError } from '../lib/toast.mjs';
import { SingleView } from '../pages/approvals/single.mjs';
import { ReplyForm } from '../pages/requests/request-detail.mjs';
import { requestUpdate } from '../pages/updates/update-rows.mjs';
import { needsSignIn } from './account-status.mjs';
import { ActionButton } from './buttons.mjs';
import { Icon } from './icons.mjs';
import { Markdown } from './markdown.mjs';
import { ProjectLink } from './project-link.mjs';
import { Skeleton } from './skeleton.mjs';
import { pendingReviews, reviewExisting } from './terms.mjs';
import { TruncatedText, workTitle } from './truncated-text.mjs';
import { ErrorNotice } from './ui.mjs';
import { UserLink } from './user-link.mjs';

/** @import {Markup} from '../types.d.ts' */
/** @typedef {{key:string,title:string,detail:string,kind:string,severity:string,at:number,path:string,ref?:string,requestedBy?:string,requesterPersonId?:string,projectId?:string,read:boolean,account?:any,leaving?:boolean,review?:import('./terms.mjs').Target,update?:any}} Entry */
/** @typedef {(action:string,key?:string)=>void} Change */
const open = observable(false);
export const notificationTotals = observable({ count: 0, critical: 0 });
/** @type {Record<string,string>} */
const icons = {
  terms: 'integrations',
  job: 'queue',
  approval: 'approvals',
  request: 'requests',
  node: 'nodes',
  doctor: 'settings',
  usage: 'usage',
  account: 'accounts',
  update: 'updates',
  security: 'updates',
};

/**
 * Toggle both bell controls together.
 * @returns {void}
 */
const toggle = () => {
  open.value = !open.value;
};

/**
 * Display only the number of outstanding actions.
 * @returns {Markup} Bell
 */
export const Bell = () => {
  const { count, critical } = notificationTotals.value;
  const label = `Notifications, ${count} need action`;
  return html`<button
    class="ghost small inbox-bell"
    aria-label=${label}
    title=${label}
    aria-expanded=${open.value}
    aria-keyshortcuts="Alt+N"
    data-tone=${critical ? 'critical' : (count && 'warning') || ''}
    onClick=${toggle}
  >
    <${Icon} name="bell" />${count ? html`<span>${count}</span>` : null}
  </button>`;
};

/**
 * Load successive pages while the panel is visible.
 * @param {AbortSignal} signal - Cancellation
 * @returns {Promise<{expanded:boolean,reviews?:import('./terms.mjs').Pending[],delivery?:any,unconfirmedChats?:string[],items:Entry[],count:number,critical:number}>} Inbox
 */
const load = async signal => {
  const size = open.value ? 500 : 1;
  const data = await api.get(`/notifications?limit=${size}`, { signal });
  while (open.value && data.next !== null && data.next < 50000) {
    const more = await api.get(`/notifications?limit=500&cursor=${data.next}`, {
      signal,
    });
    data.items.push(...more.items);
    data.next = more.next;
  }
  return { ...data, expanded: size === 500 };
};

/** @param {Entry} row - Ongoing reviews have no occurrence time. */
const timing = row =>
  row.review ? '' : ` · ${ago(row.at)}${row.read ? ' · Read' : ''}`;

/**
 * Show the project before a job notice, falling back to its ID.
 * @param {Entry} row - Notification
 * @param {import('./project-link.mjs').Project} [project] - Visible project
 * @returns {Markup} Notification details
 */
const details = (row, project) =>
  html`<p class="small muted">
    ${row.projectId && html`<${ProjectLink} project=${project} fallback=${row.projectId} onClick=${toggle} /> · `}<${Markdown}
      source=${row.detail}
      mode="inline"
      variant="compact"
      openRouteLinksInNewTab
    />${row.requestedBy ? html` · Asked by <${UserLink} personId=${row.requesterPersonId} at=${row.at} actor=${row.requestedBy} displayOnly=${row.detail === 'request'} onClick=${toggle} />` : null}${timing(row)}
  </p>`;

/** @param {Entry} row - Notification summary */
const noticeTitle = row =>
  row.kind === 'job' ? workTitle(row.title) : row.title;

/**
 * Show a summary and expand the existing decision form on demand.
 * @param {{row:Entry,project?:import('./project-link.mjs').Project,change:Change}} props - Notice and state writer
 * @returns {Markup} Row
 */
const Row = ({ row, project, change }) => {
  const [review, setReview] = useState(false);
  const title = noticeTitle(row);
  const target = row.review;
  const admin = isAdmin();
  return html`<article
    class="inbox-row"
    inert=${row.leaving}
    data-exit=${row.leaving}
  >
    <div class="inbox-line">
      <${Icon} name=${icons[row.kind] ?? 'bell'} /><${TruncatedText}
        text=${title}
        original=${row.title}
        ><strong>${title}</strong><//
      ><span class="count" data-tone=${row.severity}>${row.severity}</span>
    </div>
    ${details(row, project)}
    <div class="inbox-buttons">
      ${
        target
          ? html`<${ActionButton}
              opensDialog=${true}
              class="small primary"
              onClick=${() => reviewExisting([target])}
              >Review terms<//
            >`
          : html` <a href=${href(row.path)} onClick=${toggle}
                >${row.account && needsSignIn(row.account) ? 'Sign in' : 'Open'}</a
              >
              ${row.update && admin ? html`<${ActionButton} class="small" onClick=${() => requestUpdate(row.update.node, row.update.item)}>Update<//>` : null}
              ${row.kind === 'request' && admin ? html`<button class="small" onClick=${() => setReview(!review)}>Reply</button>` : null}
              ${row.ref ? html`<button class="small" onClick=${() => setReview(!review)}>Review</button>` : null}
              ${row.read ? null : html`<button class="small ghost" onClick=${() => change('read', row.key)}>Mark read</button>`}
              <select
                aria-label="Snooze or dismiss"
                onChange=${(/** @type {any} */ e) => {
                  change(e.target.value, row.key);
                  e.target.value = '';
                }}
              >
                <option value="" disabled selected>More</option>
                <option value="1h">Snooze 1h</option>
                <option value="1d">Snooze 1d</option>
                <option value="dismiss">Dismiss</option>
              </select>`
      }
    </div>
    ${review && row.kind === 'request' ? html`<${ReplyForm} id=${row.path.split('/').at(-1)} onSent=${() => setReview(false)} />` : null}
    ${review && row.ref ? html`<${SingleView} reference=${row.ref} />` : null}
  </article>`;
};

/**
 * Match a row against all three controls.
 * @param {Entry} row - Notification
 * @param {string} kind - Source
 * @param {string} severity - Level
 * @param {string} query - Search text
 * @returns {boolean} Whether visible
 */
const matches = (row, kind, severity, query) =>
  (!kind || row.kind === kind) &&
  (!severity || row.severity === severity) &&
  [row.title, row.detail].join(' ').toLowerCase().includes(query.toLowerCase());

/**
 * Keep disappearing rows inert through their short exit animation.
 * @param {Entry[]} items - Latest snapshot
 * @returns {Entry[]} Current rows plus exits
 */
const useExits = items => {
  const [previous, remember] = useState(items);
  useEffect(() => {
    const timer = setTimeout(() => remember(items), 180);
    return () => clearTimeout(timer);
  }, [items]);
  if (previous === items) {
    return items;
  }
  const live = new Set(items.map(row => row.key));
  return [
    ...items,
    ...previous
      .filter(row => !live.has(row.key))
      .map(row => ({ ...row, leaving: true })),
  ];
};

/**
 * Load the viewer's project list only when a job refers to one.
 * @param {Entry[]} items - Inbox entries
 * @returns {Map<string,import('./project-link.mjs').Project>} Visible projects
 */
const useInboxProjects = items => {
  const hasProjects = items.some(row => row.projectId);
  const projects = useResource(
    signal =>
      hasProjects ? api.get('/projects', { signal }) : Promise.resolve(null),
    [hasProjects]
  );
  return new Map(
    (projects.data?.projects ?? []).map((/** @type {any} */ project) => [
      project.id,
      project,
    ])
  );
};

/**
 * Filter the complete list locally so counts stay independent of filters.
 * @param {{items:Entry[],change:Change}} props - Current page
 * @returns {Markup} Groups
 */
export const Inbox = ({ items, change }) => {
  const byId = useInboxProjects(items);
  const [query, search] = useState('');
  const [kind, setKind] = useState('');
  const [severity, setSeverity] = useState('');
  const rows = useExits(items);
  const filtered = rows.filter(r => matches(r, kind, severity, query));
  const actions = filtered.filter(r => r.severity !== 'info');
  const info = filtered.filter(r => r.severity === 'info');
  return html`<div class="stack">
    <input
      type="search"
      aria-label="Search notifications"
      placeholder="Search notifications"
      value=${query}
      onInput=${(/** @type {any} */ e) => search(e.target.value)}
    />
    <div class="inbox-buttons">
      <select
        aria-label="Kind"
        value=${kind}
        onChange=${(/** @type {any} */ e) => setKind(e.target.value)}
      >
        <option value="">All kinds</option>
        ${[...new Set(items.map(r => r.kind))].map(k => html`<option>${k}</option>`)}
      </select>
      <select
        aria-label="Severity"
        value=${severity}
        onChange=${(/** @type {any} */ e) => setSeverity(e.target.value)}
      >
        <option value="">All severities</option>
        <option>critical</option>
        <option>warning</option>
        <option>info</option>
      </select>
      <button
        class="small"
        disabled=${!items.some(item => !item.review && !item.read)}
        onClick=${() => change('readAll')}
      >
        Mark all read
      </button>
    </div>
    <h3>Needs your action (${actions.length})</h3>
    ${
      actions.length
        ? Object.entries(Object.groupBy(actions, r => r.kind)).map(
            ([name, list]) =>
              html`<details key=${name} open>
                <summary>${name} (${list?.length})</summary>
                ${list?.map(row => html`<${Row} key=${row.key} row=${row} project=${row.projectId && byId.get(row.projectId)} change=${change} />`)}
              </details>`
          )
        : html`<p class="muted">No pending actions</p>`
    }
    <h3>For your information</h3>
    ${info.length ? info.map(row => html`<${Row} key=${row.key} row=${row} project=${row.projectId && byId.get(row.projectId)} change=${change} />`) : html`<p class="muted">No recent notices</p>`}
  </div>`;
};

/**
 * Register the bell shortcut for the current identity.
 * @returns {void}
 */
const useShortcut = () => {
  useEffect(() => {
    /**
     * Handle the global shortcut.
     * @param {KeyboardEvent} event - Key
     * @returns {void}
     */
    const shortcut = event => {
      if (event.altKey && event.key.toLowerCase() === 'n') {
        event.preventDefault();
        toggle();
      }
    };
    window.addEventListener('keydown', shortcut);
    return () => {
      window.removeEventListener('keydown', shortcut);
      notificationTotals.value = { count: 0, critical: 0 };
      pendingReviews.value = [];
      open.value = false;
    };
  }, []);
};

/**
 * Manage optional direct messages without affecting shared channels.
 * @param {{delivery:any,unconfirmedChats?:string[],reload:()=>Promise<void>}} props - Personal settings
 * @returns {Markup} Editor
 */
const Delivery = ({ delivery, unconfirmedChats = [], reload }) => {
  /**
   * Save the selected kinds, destinations and quiet hours.
   * @param {SubmitEvent} event - Form submission
   * @returns {Promise<void>}
   */
  const save = async event => {
    event.preventDefault();
    const values = new FormData(
      /** @type {HTMLFormElement} */ (event.currentTarget)
    );
    try {
      await api.post('/notifications', {
        action: 'delivery',
        kinds: values.getAll('kinds'),
        channels: values.getAll('channels'),
        start: Number(values.get('start')),
        end: Number(values.get('end')),
      });
      await reload();
    } catch (error) {
      toastError(error);
    }
  };
  return html`<details>
    <summary>Chat delivery</summary>
    <form class="stack" onSubmit=${save}>
      ${Object.entries({
        channels: ['web', 'telegram', 'discord'],
        kinds: [...Object.keys(icons), 'alert', 'store'],
      }).map(
        ([name, options]) =>
          html`<fieldset>
            <legend>${name}</legend>
            <div class="inbox-buttons">
              ${options.map(value => html`<label><input type="checkbox" name=${name} value=${value} checked=${delivery?.[name]?.includes(value) ?? false} /> ${value}</label>`)}
            </div>
          </fieldset>`
      )}
      ${unconfirmedChats.map(platform => html`<p key=${platform}>${platform} — Confirm this chat by sending <code>/link</code> to the bot privately. Include your link code after the command.</p>`)}
      <p>Quiet hours (UTC, equal hours disable)</p>
      ${['start', 'end'].map(name => html`<label>${name}<input type="number" name=${name} value=${delivery?.[name] ?? 0} min="0" max="23" required /></label>`)}
      <button type="submit">Save delivery</button>
    </form>
  </details>`;
};

/**
 * Follow source events and check time-dependent conditions.
 * @returns {Markup} Live region and optional dock
 */
export const Notifications = () => {
  const { data, error, reload } = useResource(load, [open.value], {
    events: [
      'webchat.message',
      'approval.*',
      'job.*',
      'request.*',
      'alert',
      'node.*',
      'orchestrator.state',
      'settings.changed',
      'integration.terms',
      'git.updated',
      'source.updated',
      'runner.updated',
    ],
    debounceMs: 1000,
    intervalMs: 60000,
  });
  useEffect(() => {
    if (data) {
      pendingReviews.value = data.reviews ?? [];
      notificationTotals.value = { count: data.count, critical: data.critical };
    }
  }, [data]);
  useShortcut();
  /**
   * Save personal state without changing the source record.
   * @param {string} action - Operation
   * @param {string} [key] - Item
   * @returns {Promise<void>}
   */
  const change = async (action, key) => {
    try {
      await api.post('/notifications', { action, key });
    } catch (err) {
      toastError(err);
    }
    await reload();
  };
  return html`<span class="sr-only" aria-live="assertive"
      >${notificationTotals.value.critical ? `${notificationTotals.value.critical} critical notifications` : ''}</span
    >
    ${
      open.value
        ? html`<aside class="inbox" aria-label="Notifications">
            <div class="inbox-line">
              <h2>Notifications</h2>
              <button
                class="ghost icon"
                aria-label="Close notifications"
                onClick=${toggle}
              >
                <${Icon} name="close" />
              </button>
            </div>
            <${ErrorNotice} error=${error} retry=${reload} />
            ${data?.expanded ? html`<${Delivery} delivery=${data.delivery} unconfirmedChats=${data.unconfirmedChats} reload=${reload} /><${Inbox} items=${data.items} change=${change} />` : !error && html`<${Skeleton} />`}
          </aside>`
        : null
    }`;
};
