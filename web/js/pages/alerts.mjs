import { useRef } from 'preact/hooks';

import { Alerts } from '../components/alerts.mjs';
import { SkeletonCard } from '../components/skeleton.mjs';
import { ErrorNotice, PageHeader } from '../components/ui.mjs';
import { api } from '../lib/api.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { status } from '../lib/status.mjs';
import { toast } from '../lib/toast.mjs';
import { useNames } from './security/names.mjs';

/** @import {LiveEvent} from '../types.d.ts' */

/** Pages of open alerts to read: far more than anyone works through. */
const OPEN_PAGES = 5;

/** Read through scoped pages, including pages that contain no visible rows.
 * @param {AbortSignal} signal - Cancellation
 * @param {'open'|'history'} view - Alerts that still hold, or the rest
 * @param {number} pages - Requested depth */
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

/** An alert that ends between the two reads is in both, so the later one wins.
 * @param {AbortSignal} signal - Cancellation
 * @param {number} pages - Requested history depth, 0 for none */
async function readAll(signal, pages) {
  const open = await read(signal, 'open', OPEN_PAGES);
  if (!pages) {
    return { events: open.events, next: '' };
  }
  const past = await read(signal, 'history', pages);
  const byId = new Map([...open.events, ...past.events].map(e => [e.id, e]));
  return {
    events: [...byId.values()].toSorted((a, b) => b.id - a.id),
    next: past.next,
  };
}

/** The feed with its history, and what to do with it.
 * @param {boolean} full - Include historical records */
function useAlerts(full) {
  // Reading further back must not reset the filter and search in Alerts.
  const pages = useRef(full ? 1 : 0);
  const feed = useResource(signal => readAll(signal, pages.current), [full], {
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
  });
  const events = feed.data?.events ?? [];
  const names = useNames(events.map(e => e.subject?.id ?? null));
  for (const node of status.value?.nodes.list ?? []) {
    names.set(node.id, node.name);
  }
  /** Add one page of history. */
  const more = () => {
    pages.current += 1;
    void feed.reload();
  };
  /** @param {number[]} ids - Selected alerts and their repeats */
  const dismiss = async ids => {
    const { dismissed } = await api.post('/alerts/dismiss', { ids });
    toast(`Dismissed ${dismissed}.`, 'ok');
    await feed.reload();
  };
  return { feed, names, more, dismiss };
}

/** @param {{full?:boolean}} props - Include historical records */
export const AlertFeed = ({ full = false }) => {
  const { feed, names, more, dismiss } = useAlerts(full);
  if (feed.loading && !feed.data) {
    return html`<${SkeletonCard}
      shape="list"
      rows=${full ? 6 : 2}
      label="Loading alerts"
    />`;
  }
  return html`${feed.error ? html`<${ErrorNotice} error=${feed.error} />` : null}
  ${feed.data ? html`<${Alerts} events=${feed.data.events} names=${names} full=${full} dismiss=${isAdmin() ? dismiss : undefined} />` : null}
  ${full && feed.data?.next ? html`<button onClick=${more}>Load older alerts</button>` : null}`;
};

/** Search and browse the alert history. */
export const AlertsPage = () =>
  html`<${PageHeader} title="Alerts" /><${AlertFeed} full />`;
