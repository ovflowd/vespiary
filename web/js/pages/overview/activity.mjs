import { useEffect, useState } from 'preact/hooks';

import { LiveIndicator } from '../../components/live-indicator.mjs';
import { Timeline } from '../../components/timeline.mjs';
import { Card, Empty, ErrorNotice, Loading } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useResource } from '../../lib/hooks.mjs';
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
  const recent = useResource(
    signal =>
      api.get(
        `/events/recent?limit=${ACTIVITY_LIMIT}&types=${ACTIVITY_TYPES.join(',')}`,
        { signal }
      ),
    []
  );
  const [live, setLive] = useState(/** @type {LiveEvent[]} */ ([]));
  useEffect(
    () =>
      subscribe(ACTIVITY_TYPES, event =>
        setLive(current => [event, ...current].slice(0, ACTIVITY_LIMIT))
      ),
    []
  );
  const events = mergeActivity(recent.data?.events ?? [], live);
  const entries = activityTimeline(
    events,
    new Set(live.map(event => event.id))
  ).slice(0, ENTRIES_SHOWN);

  return html`<${Card}
    title="Live activity"
    class="activity-card"
    actions=${html`<${LiveIndicator} state=${connection.value} />`}
  >
    <${ErrorNotice} error=${recent.error} retry=${recent.reload} />
    ${
      recent.loading && entries.length === 0
        ? html`<${Loading} />`
        : html`<${Timeline}
            label="Latest events"
            entries=${entries}
            live=${true}
            empty=${html`<${Empty} title="No activity yet">
              <p class="small">
                Jobs, requests, approvals and alerts appear here as they happen.
              </p>
            <//>`}
          />`
    }
  <//>`;
};
