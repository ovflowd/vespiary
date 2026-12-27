import { useRef } from 'preact/hooks';

import { Alerts } from '../components/alerts.mjs';
import { PagingFooter, usePaging } from '../components/paging.mjs';
import { SkeletonCard } from '../components/skeleton.mjs';
import { ErrorNotice } from '../components/ui/error-notice.mjs';
import { PageHeader } from '../components/ui/page-header.mjs';
import { api } from '../lib/api.mjs';
import { html } from '../lib/html.mjs';
import { may } from '../lib/rights.mjs';
import { status } from '../lib/status.mjs';
import { toast } from '../lib/toast.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { useNames } from './security/names.mjs';

/** @import { Markup, Resource, LiveEvent } from '../types.d.ts' */
/** @import { Paging } from '../components/paging.mjs' */
/** @import { Names } from './security/names.mjs' */
/**
 * @typedef {{events: LiveEvent[]; next: string}} AlertPage
 */

/** Pages of open alerts to read: far more than anyone works through. */
const OPEN_PAGES = 5;

/** Read through scoped pages, including pages that contain no visible rows.
 * @param {AbortSignal} signal - Cancellation
 * @param {'open'|'history'} view - Alerts that still hold, or the rest
 * @param {number} pages - Requested depth
 * @returns {Promise<{ events: LiveEvent[]; next: string }>} The alerts in this
 * slice and the next cursor
 */
async function read(signal, view, pages) {
  /** @type {LiveEvent[]} */
  const events = [];
  let next = '';
  for (let i = 0; i < pages; i++) {
    const page = await api.get(
      `/events/recent?limit=100&alerts=${view}${
        next ? `&before=${encodeURIComponent(next)}` : ''
      }`,
      { signal }
    );
    events.push(...page.events);
    next = page.next;
    if (!next) {
      break;
    }
  }
  return { events, next };
}

/** Events that may change the alerts returned by either view. */
const refresh = {
  events: [
    'alert',
    'alert.changed',
    'job.review',
    'job.succeeded',
    'job.failed',
    'job.cancelled',
    'job.updated',
    'orchestrator.state',
  ],
  intervalMs: 60000,
};

/** The feed with its history, and what to do with it.
 * @param {boolean} full - Include historical records
 * @returns {{
 * open: Resource<AlertPage> & {replace: (value: AlertPage) => void};
 * history: Resource<AlertPage | undefined> & {replace: (value: AlertPage |
 * undefined) => void};
 * events: LiveEvent[];
 * names: Names;
 * paging: Paging;
 * dismiss: (ids: number[]) => Promise<void>
 * }} Open and historical alerts with paging and dismissal controls
 */
function useAlerts(full) {
  const pages = useRef(1);
  // Read apart: a failed or slow history page must not keep stale open rows.
  // An alert that ends between the two reads is in both, and history wins.
  const open = useResource(
    signal => read(signal, 'open', OPEN_PAGES),
    [],
    refresh
  );
  const history = useResource(
    signal =>
      full
        ? read(signal, 'history', pages.current)
        : Promise.resolve(undefined),
    [full],
    refresh
  );
  const paging = usePaging(
    'alert-history',
    history.error ? null : (history.data?.next ?? null),
    async () => {
      pages.current += 1;
      await history.reload();
      return 0;
    }
  );
  const byId = new Map(
    [...(open.data?.events ?? []), ...(history.data?.events ?? [])].map(e => [
      e.id,
      e,
    ])
  );
  const events = [...byId.values()].toSorted((a, b) => b.id - a.id);
  const names = useNames(events.map(e => e.subject?.id ?? null));
  for (const node of status.value?.nodes.list ?? []) {
    names.set(node.id, node.name);
  }
  /** @param {number[]} ids - Selected alerts and their repeats */
  const dismiss = async ids => {
    let count = 0;
    try {
      for (let i = 0; i < ids.length; i += 500) {
        const { dismissed } = await api.post('/alerts/dismiss', {
          ids: ids.slice(i, i + 500),
        });
        count += dismissed;
      }
      toast(`Dismissed ${count}.`, 'ok');
    } finally {
      void history.reload();
      await open.reload();
    }
  };
  return { open, history, events, names, paging, dismiss };
}

/**
 * @param {{full?:boolean}} props - Include historical records
 * @returns {Markup} Alert rows, loading or error feedback, and paging controls
 */
export const AlertFeed = ({ full = false }) => {
  const { open, history, events, names, paging, dismiss } = useAlerts(full);
  if (open.loading && !open.data) {
    return html`<${SkeletonCard}
      shape="list"
      rows=${full ? 6 : 2}
      label="Loading alerts"
    />`;
  }
  return html`<${ErrorNotice} error=${open.error} retry=${open.reload} />
    <${ErrorNotice} error=${history.error} retry=${history.reload} />
    <${Alerts}
      events=${events}
      names=${names}
      full=${full}
      dismiss=${may('operate') ? dismiss : undefined}
      historyFooter=${html`<${PagingFooter} paging=${paging} moreLabel="Load older alerts" />`}
    />`;
};

/** Search and browse the alert history.
 * @returns {Markup} The full alerts feed under its page header
 */
export const AlertsPage = () =>
  html`<${PageHeader} title="Alerts" /><${AlertFeed} full />`;
