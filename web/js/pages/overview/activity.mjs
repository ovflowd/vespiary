import { useEffect, useState } from 'preact/hooks';

import { Card, ErrorNotice, Time } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { subscribe } from '../../lib/live.mjs';
import {
  ACTIVITY_LIMIT,
  ACTIVITY_TYPES,
  describeEvent,
  mergeActivity,
} from './feed.mjs';

/** @import { LiveEvent, Markup } from '../../types.d.ts' */

/**
 * One event of the feed on one line, the full text as its tooltip.
 *
 * @param {{ event: LiveEvent }} props - The event
 * @returns {Markup} The list item
 */
const ActivityItem = ({ event }) => {
  const text = describeEvent(event);

  return html`<li class="small">
    <span class="truncate" title=${text}>${text}</span
    ><span class="muted nowrap"><${Time} at=${event.at} /></span>
  </li>`;
};

/**
 * The latest jobs, requests, approvals and alerts, live.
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

  return html`<${Card} title="Live activity">
    <${ErrorNotice} error=${recent.error} retry=${recent.reload} />
    ${
      events.length === 0
        ? html`<p class="muted small">Events appear here as they happen.</p>`
        : html`<ul class="bar-list activity-list" aria-live="polite">
            ${events.map(event => html`<${ActivityItem} event=${event} />`)}
          </ul>`
    }
  <//>`;
};
