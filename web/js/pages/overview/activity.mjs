import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'preact/hooks';

import { LiveIndicator } from '../../components/live-indicator.mjs';
import { Marker, TIMELINE_KINDS } from '../../components/timeline.mjs';
import { Card, Empty, ErrorNotice } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { ago, dateTime } from '../../lib/format.mjs';
import { useResource, useTick } from '../../lib/hooks.mjs';
import { classes, html } from '../../lib/html.mjs';
import { connection, subscribe } from '../../lib/live.mjs';
import { href } from '../../lib/router.mjs';
import { activityLimit } from '../settings/dashboard.mjs';
import {
  ACTIVITY_TYPES,
  activityTimeline,
  emptyFeed,
  mergeActivity,
  receiveActivity,
} from './feed.mjs';

/** @import { ConnectionState, LiveEvent, Markup, TimelineEntry } from '../../types.d.ts' */

/**
 * Fetch a replacement snapshot after an interruption.
 * @param {number} limit - Browser preference
 * @param {AbortSignal} signal - Cancel on unmount or another resync
 * @returns {Promise<LiveEvent[]>} Latest events
 */
const readActivity = async (limit, signal) => {
  const page = await api.get(
    `/events/recent?limit=${limit}&types=${ACTIVITY_TYPES.join(',')}`,
    { signal }
  );
  return page.events;
};

/**
 * Render one fixed-height line without disclosure measurements or row timers.
 * @param {TimelineEntry} entry - A subject or a burst
 * @returns {Markup} The row
 */
const row = entry => {
  const { icon, tone } = TIMELINE_KINDS[entry.kind];
  const step = entry.steps?.at(-1)?.label;
  const label =
    entry.steps && entry.steps.length > 1
      ? `${entry.label} ${step}`
      : entry.label;
  const title = [label, entry.text].filter(Boolean).join(' · ');
  const tooltip = [title, entry.note].filter(Boolean).join(' — ');
  return html`<li
    key=${entry.key}
    class=${classes('timeline-entry', `tone-${tone}`, entry.fresh && 'fresh')}
  >
    <${Marker} icon=${icon} />
    ${
      entry.href
        ? html`<a class="truncate" href=${entry.href} title=${tooltip}
            >${title}</a
          >`
        : html`<span class="truncate" title=${tooltip}>${title}</span>`
    }
    <time
      class="muted nowrap"
      datetime=${new Date(entry.at).toISOString()}
      title=${dateTime(entry.at)}
      >${ago(entry.at)}</time
    >
  </li>`;
};

/**
 * Subscribe before reading so events during the request survive its response.
 * @param {typeof readActivity} read - Latest snapshot
 * @param {typeof subscribe} listen - Shared event channel
 * @param {ConnectionState} state - Channel health
 * @param {number} limit - Maximum events retained
 * @returns Current feed and scroll region
 */
const useActivity = (read, listen, state, limit) => {
  const body = useRef(/** @type {HTMLDivElement|null} */ (null));
  const [feed, setFeed] = useState(emptyFeed);
  const newest = useRef(0);
  const previous = useRef(state);
  useLayoutEffect(() => {
    newest.current = feed.events[0]?.id ?? 0;
  }, [feed.events]);
  useEffect(
    () =>
      listen(ACTIVITY_TYPES, event => {
        const scrolled = (body.current?.scrollTop ?? 0) > 0;
        setFeed(current => receiveActivity(current, event, scrolled, limit));
      }),
    [listen, limit]
  );
  const recent = useResource(
    async signal => {
      const before = newest.current;
      const events = await read(limit, signal);
      if (!signal.aborted) {
        const reading = (body.current?.scrollTop ?? 0) > 0;
        setFeed(current => {
          // Keep only arrivals racing this request, never pre-drop history.
          const live = current.events.filter(event => event.id > before);
          const merged = mergeActivity(events, live, limit);
          const head = current.events[0]?.id ?? 0;
          const missed = merged.filter(event => event.id > head).length;
          return {
            events: merged,
            fresh: current.fresh,
            count: reading ? current.count + missed : 0,
          };
        });
      }
    },
    [limit, read]
  );
  useEffect(() => {
    if (state === 'open' && previous.current !== 'open') {
      void recent.reload();
    }
    previous.current = state;
  }, [state]);

  /** Clear the unseen count when the reader reaches the newest entry. */
  const scroll = () => {
    if (body.current?.scrollTop === 0) {
      setFeed(current => (current.count ? { ...current, count: 0 } : current));
    }
  };

  /** Return to the top without waiting for a scroll event. */
  const jump = () => {
    body.current?.scrollTo(0, 0);
    scroll();
  };

  return { body, feed, recent, scroll, jump };
};

/**
 * Keep the first surviving row in place as new events displace older ones.
 * @param {{current: HTMLDivElement|null}} body - Scroll region
 * @param {TimelineEntry[]} entries - Newest first
 */
const useReadingPosition = (body, entries) => {
  const keys = useRef(/** @type {TimelineEntry['key'][]} */ ([]));
  useLayoutEffect(() => {
    const region = body.current;
    const next = entries.map(entry => entry.key);
    if (region && region.scrollTop > 0) {
      // A prepend can replace a folded head, and the total height may stay fixed.
      const anchor = next.find(key => keys.current.includes(key));
      const height = region.querySelector('li')?.offsetHeight ?? 0;
      if (anchor !== undefined) {
        region.scrollTop +=
          (next.indexOf(anchor) - keys.current.indexOf(anchor)) * height;
      }
    }
    keys.current = next;
  }, [entries]);
};

/**
 * The latest jobs, requests, approvals and alerts.
 * @param {{read?: typeof readActivity, listen?: typeof subscribe, state?: ConnectionState, limit?: number}} props - Event sources and browser preference
 * @returns {Markup} The card
 */
export const Activity = ({
  read = readActivity,
  listen = subscribe,
  state = connection.value,
  limit,
}) => {
  const [preference] = useState(activityLimit);
  const { body, feed, recent, scroll, jump } = useActivity(
    read,
    listen,
    state,
    limit ?? preference
  );
  useTick(15_000);
  const entries = useMemo(
    () =>
      activityTimeline(feed.events, new Set(feed.fresh ? [feed.fresh] : [])),
    [feed.events]
  );
  useReadingPosition(body, entries);
  return html`<${Card}
    title="Live activity"
    class="activity-card"
    actions=${html`<${LiveIndicator} state=${state === 'open' ? 'open' : 'connecting'} />`}
  >
    <div class="activity-body">
      <div
        class="overview-scroll activity-scroll"
        ref=${body}
        tabindex="0"
        role="region"
        aria-label="Activity history"
        onScroll=${scroll}
      >
        <${ErrorNotice} error=${recent.error} retry=${recent.reload} />
        <ol
          class="timeline small"
          aria-label="Latest events"
          aria-live="polite"
        >
          ${entries.map(row)}
        </ol>
        ${
          !entries.length && !recent.loading && !recent.error
            ? html`<${Empty} title="No activity yet">
                <p class="small">
                  Jobs, requests, approvals and alerts appear here as they
                  happen.
                </p>
              <//>`
            : null
        }
      </div>
      <div class="row between small">
        <a href=${href('/logs')}>View all</a>
        ${feed.count ? html`<button type="button" class="small activity-new" onClick=${jump}>${feed.count} new</button>` : null}
      </div>
    </div>
  <//>`;
};
