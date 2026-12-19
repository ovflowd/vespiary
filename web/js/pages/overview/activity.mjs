import { useEffect, useRef, useState } from 'preact/hooks';

import { LiveIndicator } from '../../components/live-indicator.mjs';
import { PagingFooter, usePaging } from '../../components/paging.mjs';
import { Skeleton } from '../../components/skeleton.mjs';
import { Timeline } from '../../components/timeline.mjs';
import { Card, Empty, ErrorNotice } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { connection, subscribe } from '../../lib/live.mjs';
import {
  ACTIVITY_LIMIT,
  ACTIVITY_TYPES,
  activityTimeline,
  emptyFeed,
  mergeActivity,
  receiveActivity,
  resumeFeed,
} from './feed.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { ActivityPage } from './feed.mjs' */

/**
 * Read the next slice of the event log.
 * @param {string} before - Exclusive cursor, empty for the newest page
 * @param {AbortSignal} signal - Cancel on unmount
 * @returns {Promise<ActivityPage>} Events and continuation
 */
const readActivity = async (before, signal) => {
  const page = await api.get(
    `/events/recent?limit=${ACTIVITY_LIMIT}&types=${ACTIVITY_TYPES.join(',')}${before ? `&before=${before}` : ''}`,
    { signal }
  );
  return { events: page.events, next: page.next ? String(page.next) : null };
};

/**
 * Keep a single cursor across the initial request, live stream and older pages.
 * @param {typeof readActivity} read - History source
 * @param {typeof subscribe} listen - Live source
 * @returns Window and scroll controls
 */
const useActivity = (read, listen) => {
  const [reading, setReading] = useState(false);
  const body = useRef(/** @type {HTMLDivElement|null} */ (null));
  const [feed, setFeed] = useState(emptyFeed);
  useEffect(
    () =>
      listen(ACTIVITY_TYPES, event => {
        const scrolled = (body.current?.scrollTop ?? 0) > 0;
        setFeed(current => receiveActivity(current, event, scrolled));
      }),
    [listen]
  );
  const recent = useResource(async signal => {
    const page = await read('', signal);
    if (!signal.aborted) {
      setFeed(current =>
        resumeFeed({
          ...current,
          events: mergeActivity(page.events, current.events),
          next: page.next,
        })
      );
    }
  }, []);
  const paging = usePaging(
    reading ? 'history' : 'activity',
    feed.next,
    async (cursor, signal) => {
      const page = await read(cursor, signal);
      if (!signal.aborted) {
        setFeed(current =>
          current.next === cursor
            ? {
                ...current,
                events: mergeActivity(current.events, page.events),
                next: page.next,
              }
            : current
        );
      }
      return page.events.length;
    }
  );

  /** Resume trimming when the reader reaches the newest entry. */
  const scroll = () => {
    const scrolled = (body.current?.scrollTop ?? 0) > 0;
    setReading(scrolled);
    if (!scrolled) {
      setFeed(resumeFeed);
    }
  };
  return { body, feed, recent, paging, reading, scroll };
};

/**
 * The latest jobs, requests, approvals and alerts as a timeline, live.
 * @param {{read?: typeof readActivity, listen?: typeof subscribe}} props - Event sources
 * @returns {Markup} The card
 */
export const Activity = ({ read = readActivity, listen = subscribe }) => {
  const { body, feed, recent, paging, reading, scroll } = useActivity(
    read,
    listen
  );
  const entries = activityTimeline(feed.events, feed.fresh);

  /** Return to live updates and release older pages. */
  const jump = () => {
    body.current?.scrollTo(0, 0);
    scroll();
  };

  return html`<${Card}
    title="Live activity"
    class="activity-card"
    actions=${html`<${LiveIndicator} state=${connection.value} />
      ${feed.count ? html`<button type="button" class="small activity-new" onClick=${jump}>${feed.count} new</button>` : null}`}
  >
    <div
      class="overview-scroll activity-scroll"
      ref=${body}
      tabindex="0"
      role="region"
      aria-label="Activity history"
      onScroll=${scroll}
    >
      <${ErrorNotice} error=${recent.error} retry=${recent.reload} />
      ${
        recent.loading && !entries.length
          ? html`<${Skeleton} />`
          : html`<${Timeline}
              label="Latest events"
              entries=${entries}
              live=${true}
              empty=${
                paging.next || recent.error
                  ? false
                  : html`<${Empty} title="No activity yet">
                      <p class="small">
                        Jobs, requests, approvals and alerts appear here as they
                        happen.
                      </p>
                    <//>`
              }
            />`
      }
      ${paging.busy ? html`<${Skeleton} />` : null}
      ${entries.length || paging.next ? html`<${PagingFooter} paging=${paging} automatic=${reading} endLabel="No older events" />` : null}
    </div>
  <//>`;
};
