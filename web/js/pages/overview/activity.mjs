import { useEffect, useState } from 'preact/hooks';

import { Card, ErrorNotice, Time } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { subscribe } from '../../lib/live.mjs';

/** @import { LiveEvent, Markup } from '../../types.d.ts' */

const ACTIVITY_TYPES = [
  'job.queued',
  'job.started',
  'job.succeeded',
  'job.failed',
  'job.parked',
  'request.posted',
  'approval.requested',
  'approval.decided',
  'approval.expired',
  'orchestrator.state',
  'alert',
];

/** Most events shown. */
const ACTIVITY_LIMIT = 12;

/** How each job event starts its line. */
const JOB_EVENTS = /** @type {Record<string, string>} */ ({
  'job.queued': 'Job queued',
  'job.started': 'Job started',
  'job.succeeded': 'Job finished',
  'job.failed': 'Job failed',
  'job.parked': 'Job parked',
});

/**
 * One line for a job event.
 *
 * @param {LiveEvent} event - A `job.*` event
 * @returns {string} e.g. `Job failed: Fix login (exit 1)`
 */
const describeJob = event => {
  const data = event.data ?? {};
  const reason =
    event.type === 'job.failed' && data.error ? ` (${data.error})` : '';

  return `${JOB_EVENTS[event.type]}: ${data.title ?? event.subject?.id ?? ''}${reason}`;
};

/**
 * One line for an approval event.
 *
 * @param {LiveEvent} event - An `approval.*` event
 * @returns {string} e.g. `Approval A3 approved`
 */
const describeApproval = event => {
  const data = event.data ?? {};
  if (event.type === 'approval.requested') {
    return `Approval ${data.ref ?? ''} requested${data.summary ? `: ${data.summary}` : ''}`;
  }

  return `Approval ${data.ref ?? ''} ${data.state ?? 'decided'}`;
};

/**
 * One line of the activity feed for an event.
 *
 * @param {LiveEvent} event - The event
 * @returns {string} What happened
 */
const describe = event => {
  const data = event.data ?? {};
  switch (event.type) {
    case 'request.posted':
      return `New request${data.title ? `: ${data.title}` : ''}`;
    case 'approval.requested':
    case 'approval.decided':
      return describeApproval(event);
    case 'orchestrator.state':
      return `Orchestrator is ${data.state}`;
    case 'alert':
      return data.text ?? 'Alert';
    default: {
      if (Object.hasOwn(JOB_EVENTS, event.type)) {
        return describeJob(event);
      }

      const subject = event.subject?.id ?? '';

      return `${event.type}${subject ? ` · ${subject}` : ''}`;
    }
  }
};

/**
 * Newest first, each event once: the recent events loaded on mount and the live
 * ones can overlap.
 *
 * @param {LiveEvent[]} recent - Events loaded on mount
 * @param {LiveEvent[]} live - Events received since
 * @returns {LiveEvent[]} The newest `ACTIVITY_LIMIT` events
 */
const mergeActivity = (recent, live) => {
  const byId = new Map([...recent, ...live].map(event => [event.id, event]));

  return [...byId.values()]
    .toSorted((a, b) => b.id - a.id)
    .slice(0, ACTIVITY_LIMIT);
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
        : html`<ul class="bar-list" aria-live="polite">
            ${events.map(
              event =>
                html`<li class="row between small">
                  <span>${describe(event)}</span
                  ><span class="muted"><${Time} at=${event.at} /></span>
                </li>`
            )}
          </ul>`
    }
  <//>`;
};
