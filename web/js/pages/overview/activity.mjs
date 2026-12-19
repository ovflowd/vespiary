import { useEffect, useState } from 'preact/hooks';

import { LiveIndicator } from '../../components/live-indicator.mjs';
import {
  PagingFooter,
  useCursorList,
  useWindowedList,
} from '../../components/paging.mjs';
import { Skeleton } from '../../components/skeleton.mjs';
import { Timeline } from '../../components/timeline.mjs';
import { Card, Empty, ErrorNotice } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { connection, subscribe } from '../../lib/live.mjs';
import {
  ACTIVITY_LIMIT,
  ACTIVITY_TYPES,
  activityTimeline,
  ENTRIES_SHOWN,
  mergeActivity,
} from './feed.mjs';

/** @import { LiveEvent, Markup } from '../../types.d.ts' */

/**
 * The latest jobs, requests, approvals and alerts as a timeline, live.
 *
 * @returns {Markup} The card
 */
export const Activity = () => {
  const recent = useCursorList(
    'activity',
    async (before, signal) => {
      const page = await api.get(
        `/events/recent?limit=${ACTIVITY_LIMIT}&types=${ACTIVITY_TYPES.join(',')}${before ? `&before=${before}` : ''}`,
        { signal }
      );
      return {
        items: page.events,
        next: page.next ? String(page.next) : null,
      };
    },
    []
  );
  const [live, setLive] = useState(/** @type {LiveEvent[]} */ ([]));
  useEffect(
    () =>
      subscribe(ACTIVITY_TYPES, event =>
        setLive(current => [event, ...current])
      ),
    []
  );
  const events = mergeActivity(recent.items, live);
  const entries = activityTimeline(
    events,
    new Set(live.map(event => event.id))
  );
  const { items, paging } = useWindowedList(entries, '', ENTRIES_SHOWN);
  const more = paging?.next ? paging : recent.paging;

  return html`<${Card}
    title="Live activity"
    class="activity-card"
    actions=${html`<${LiveIndicator} state=${connection.value} />`}
  >
    <${ErrorNotice} error=${recent.error} retry=${recent.reload} />
    ${
      recent.loading && entries.length === 0
        ? html`<${Skeleton} />`
        : html`<${Timeline}
            label="Latest events"
            entries=${items}
            live=${true}
            empty=${
              more.next
                ? null
                : html`<${Empty} title="No activity yet">
                    <p class="small">
                      Jobs, requests, approvals and alerts appear here as they
                      happen.
                    </p>
                  <//>`
            }
          />`
    }
    ${more.busy ? html`<${Skeleton} />` : null}${entries.length || more.next ? html`<${PagingFooter} paging=${more} />` : null}
  <//>`;
};
