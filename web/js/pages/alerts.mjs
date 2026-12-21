import { useState } from 'preact/hooks';

import { Alerts } from '../components/alerts.mjs';
import { SkeletonCard } from '../components/skeleton.mjs';
import { ErrorNotice, PageHeader } from '../components/ui.mjs';
import { api } from '../lib/api.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { status } from '../lib/status.mjs';
import { useNames } from './security/names.mjs';

/** @import {LiveEvent} from '../types.d.ts' */

/** Read through scoped pages, including pages that contain no visible rows.
 * @param {AbortSignal} signal - Cancellation
 * @param {number} pages - Requested history depth */
async function read(signal, pages) {
  /** @type {LiveEvent[]} */
  const events = [];
  let next = '';
  for (let i = 0; i < pages; i++) {
    const page = await api.get(
      `/events/recent?limit=100&types=alert${
        next ? `&before=${encodeURIComponent(next)}` : ''
      }`,
      { signal }
    );
    events.push(
      ...page.events.filter((/** @type {LiveEvent} */ e) => e.type === 'alert')
    );
    next = page.next;
    if (!next) {
      break;
    }
  }
  return { events, next };
}

/** @param {{full?:boolean}} props - Include historical records */
export const AlertFeed = ({ full = false }) => {
  const [pages, setPages] = useState(1);
  const feed = useResource(signal => read(signal, pages), [pages], {
    events: [
      'alert',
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
  if (feed.loading && !feed.data) {
    return html`<${SkeletonCard}
      shape="list"
      rows=${full ? 6 : 2}
      label="Loading alerts"
    />`;
  }
  return html`${feed.error ? html`<${ErrorNotice} error=${feed.error} />` : null}
  ${feed.data ? html`<${Alerts} events=${events} names=${names} full=${full} />` : null}
  ${full && feed.data?.next ? html`<button onClick=${() => setPages(pages + 1)}>Load older alerts</button>` : null}`;
};

/** Search and browse the alert history. */
export const AlertsPage = () =>
  html`<${PageHeader} title="Alerts" /><${AlertFeed} full />`;
