import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'preact/hooks';

import { LiveBadge } from '../../components/live-badge.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { Marker, TIMELINE_KINDS } from '../../components/timeline.mjs';
import { Tooltip } from '../../components/tooltip.mjs';
import { TruncatedText, workTitle } from '../../components/truncated-text.mjs';
import { Card } from '../../components/ui/card.mjs';
import { DataTable } from '../../components/ui/data-table.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { api } from '../../lib/api.mjs';
import { ago, dateTime } from '../../lib/format.mjs';
import { classes, html } from '../../lib/html.mjs';
import { useJobTitles } from '../../lib/job-titles.mjs';
import { connection, subscribe } from '../../lib/live.mjs';
import { href } from '../../lib/router.mjs';
import { useTick } from '../../lib/use-poll.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { activityLimit } from '../settings/dashboard.mjs';
import {
  ACTIVITY_TYPES,
  activityTimeline,
  emptyFeed,
  mergeActivity,
  receiveActivity,
  unnamedJobs,
} from './feed.mjs';

/** @import { RefObject } from 'preact' */

/** @import { Feed } from './feed.mjs' */

/**
 * @import {
 *   ConnectionState,
 *   LiveEvent,
 *   Markup,
 *   Resource,
 *   TimelineEntry,
 * } from '../../types.d.ts'
 */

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
 * @param {TimelineEntry} entry - One recent event
 * @returns {Markup} The row
 */
const row = entry => {
  const { icon, tone } = TIMELINE_KINDS[entry.kind];
  const original = entry.text || entry.label;
  const title = entry.href?.includes('/jobs/') ? workTitle(original) : original;
  return html`<tr key=${entry.key}>
    <td>
      <${TruncatedText}
        composite
        text=${title}
        original=${original}
        detail=${[entry.label, entry.note].filter(Boolean).join(' · ')}
        ><a
          class=${classes('timeline-entry', `tone-${tone}`, entry.fresh && 'fresh')}
          href=${entry.href ?? href('/logs')}
          aria-description=${entry.note}
        >
          <${Marker} icon=${icon} />
          <span class="truncate"
            >${entry.text && html`<span class="sr-only">${entry.label} </span>`}${title}</span
          >
        </a><//
      >
    </td>
    <td>
      <${Tooltip} content=${dateTime(entry.at)} toggleOnClick=${false}
        ><time
          tabindex="0"
          class="muted nowrap"
          datetime=${new Date(entry.at).toISOString()}
          >${ago(entry.at)}</time
        ><//
      >
    </td>
  </tr>`;
};

/**
 * Subscribe before reading so events during the request survive its response.
 * @param {typeof readActivity} read - Latest snapshot
 * @param {typeof subscribe} listen - Shared event channel
 * @param {ConnectionState} state - Channel health
 * @param {number} limit - Maximum events retained
 * @returns {{ feed: Feed; recent: Resource<void> & { replace: (value: void) => void; }; }} Current feed and request state
 */
const useActivity = (read, listen, state, limit) => {
  const [feed, setFeed] = useState(emptyFeed);
  const newest = useRef(0);
  const previous = useRef(state);
  useLayoutEffect(() => {
    newest.current = feed.events[0]?.id ?? 0;
  }, [feed.events]);
  useEffect(
    () =>
      listen(ACTIVITY_TYPES, event => {
        setFeed(current => receiveActivity(current, event, limit));
      }),
    [listen, limit]
  );
  const recent = useResource(
    async signal => {
      const before = newest.current;
      const events = await read(limit, signal);
      if (!signal.aborted) {
        setFeed(current => {
          // Keep only arrivals racing this request, never pre-drop history.
          const live = current.events.filter(event => event.id > before);
          const merged = mergeActivity(events, live, limit);
          return { events: merged, fresh: current.fresh };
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

  return { feed, recent };
};

/**
 * Count whole tracks only. Size containment lets the grid set the available
 * space independently of the number of links we render, and the number of
 * events keep it from asking for more than they need.
 * @param {boolean} loading - Wait until the timeline mounts
 * @param {number} events - How many there are
 * @returns {{ list: RefObject<HTMLDivElement | null>; rows: number }} The
 * list ref and number of timeline rows it can show
 */
const useActivityRows = (loading, events) => {
  const list = useRef(/** @type {HTMLDivElement | null} */ (null));
  const [rows, setRows] = useState(0);
  useLayoutEffect(() => {
    list.current?.style.setProperty('--activity-events', String(events));
  }, [loading, events]);
  useLayoutEffect(() => {
    const element = list.current;
    if (!element) {
      return;
    }
    const observer = new ResizeObserver(entries => {
      const style = getComputedStyle(element);
      const rowHeight = Number.parseFloat(style.gridAutoRows);
      for (const entry of entries) {
        setRows(
          Math.max(0, Math.floor(entry.contentRect.height / rowHeight) - 1)
        );
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [loading]);
  return { list, rows };
};

/**
 * The rows that fit, each job by its title.
 * @param {Feed} feed - Current events
 * @param {number} rows - Complete rows that fit in the card
 * @returns {TimelineEntry[]} The timeline entries sized to the activity panel
 */
const useTimeline = ({ events, fresh }, rows) => {
  const unnamed = useMemo(() => unnamedJobs(events, rows), [events, rows]);
  const titles = useJobTitles(unnamed);
  return useMemo(
    () => activityTimeline(events, new Set(fresh ? [fresh] : []), rows, titles),
    [events, fresh, rows, titles]
  );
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
  const { feed, recent } = useActivity(
    read,
    listen,
    state,
    limit ?? preference
  );
  useTick(15_000);
  const loading = recent.loading && !feed.events.length;
  const { list, rows } = useActivityRows(loading, feed.events.length);
  const entries = useTimeline(feed, rows);

  if (loading) {
    return html`<${SkeletonCard}
      class="activity-card"
      shape="list"
      label="Loading activity"
    />`;
  }
  const quiet = !feed.events.length && !recent.loading && !recent.error;
  return html`<${Card}
    title="Live activity"
    class="activity-card"
    actions=${html`<${LiveBadge} state=${state === 'open' ? 'open' : 'connecting'} />`}
  >
    <${ErrorNotice} error=${recent.error} retry=${recent.reload} />
    ${quiet ? html`<p class="muted small">No activity yet.</p>` : null}
    <div class="activity-body">
      <div ref=${list} class="activity-space">
        ${
          entries.length > 0 &&
          html`<${DataTable}
            class="table-wrap activity-table small"
            caption="Latest events"
            columns=${['Event', 'When']}
          >
            ${entries.map(row)}
          <//>`
        }
      </div>
    </div>
    <footer class="card-more">
      <a href=${href('/logs')}>View all activity</a>
    </footer>
  <//>`;
};
