import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { classes, html } from '../lib/html.mjs';
import { Disclosure } from './disclosure.mjs';
import { Icon } from './icons.mjs';
import { TruncatedText, workTitle } from './truncated-text.mjs';
import { Empty } from './ui/empty.mjs';
import { Time } from './ui/time.mjs';

/** @import { Markup, TimelineEntry, TimelineKind, TimelineStep } from '../types.d.ts' */

/**
 * Neither the text nor the note of an entry is cut off.
 *
 * @type {Readonly<{ text: boolean, note: boolean }>}
 */
const NOTHING_CUT = Object.freeze({ text: false, note: false });

/**
 * Icon and tone of each kind of entry, from the palette the state badges use.
 * Every kind has a label of its own too, so colour is never the only cue;
 * `other` is a plain dot.
 *
 * @type {Readonly<Record<TimelineKind, { icon: string | null, tone: string }>>}
 */
export const TIMELINE_KINDS = Object.freeze({
  merge: { icon: 'git-merge', tone: 'info' },
  queued: { icon: 'plus', tone: 'neutral' },
  started: { icon: 'play', tone: 'info' },
  finished: { icon: 'check', tone: 'ok' },
  failed: { icon: 'close', tone: 'danger' },
  cancelled: { icon: 'stop', tone: 'neutral' },
  parked: { icon: 'pause', tone: 'warn' },
  requeued: { icon: 'refresh', tone: 'warn' },
  'node-down': { icon: 'nodes', tone: 'danger' },
  'node-up': { icon: 'nodes', tone: 'ok' },
  'approval-requested': { icon: 'bell', tone: 'warn' },
  'approval-approved': { icon: 'approvals', tone: 'ok' },
  'approval-denied': { icon: 'close', tone: 'danger' },
  'approval-closed': { icon: 'approvals', tone: 'neutral' },
  request: { icon: 'requests', tone: 'violet' },
  paused: { icon: 'pause', tone: 'warn' },
  resumed: { icon: 'play', tone: 'ok' },
  security: { icon: 'security', tone: 'warn' },
  'security-resolved': { icon: 'security', tone: 'ok' },
  other: { icon: null, tone: 'neutral' },
});

/**
 * The dot on the rail: the kind's icon in its tone, or a small plain dot.
 *
 * @param {{ icon: string | null }} props - The icon, if the kind has one
 * @returns {Markup} The marker, hidden from assistive tech (the label says it)
 */
export const Marker = ({ icon }) =>
  html`<span
    class=${classes('timeline-marker', !icon && 'dot')}
    aria-hidden="true"
    >${icon ? html`<${Icon} name=${icon} />` : null}</span
  >`;

/**
 * What a folded entry went through, as `queued → started → finished`.
 *
 * @param {{ label: string, steps: TimelineStep[] }} props - What the steps
 * are of, and the steps, oldest first
 * @returns {Markup} The label and the steps as a list
 */
const Progression = ({ label, steps }) =>
  html`<div class="timeline-label">
    <span>${label}</span>
    <ol class="timeline-steps">
      ${steps.map(
        (step, index) =>
          html`<li key=${step.key}>
            ${index > 0 ? html`<span class="timeline-arrow" aria-hidden="true">→</span>` : null}${step.label}
          </li>`
      )}
    </ol>
  </div>`;

/**
 * Each step of a folded entry with its own time and note, oldest first.
 *
 * @param {{ steps: TimelineStep[] }} props - The steps
 * @returns {Markup} The list
 */
const History = ({ steps }) =>
  html`<ol class="timeline-history">
    ${steps.map(
      step =>
        html`<li key=${step.key}>
          <span class="muted"><${Time} at=${step.at} /></span>
          <span>
            ${step.label}${step.note ? html`<span class="muted"> · ${step.note}</span>` : null}
          </span>
        </li>`
    )}
  </ol>`;

/**
 * Whether a clamped element shows less than all of its text.
 *
 * @param {Element | null} element - The element, if the entry has it
 * @returns {boolean} True when its lines cut some off
 */
const isCut = element =>
  element !== null &&
  (element.scrollHeight - element.clientHeight > 1 ||
    element.scrollWidth > element.clientWidth);

/**
 * What an entry shows only on request: the steps of a folded entry, and the
 * whole of a text or note that its two lines cut off. Only layout knows what
 * they cut off, as it depends on the card's width, so the details measure the
 * text and the note beside them, again whenever their width changes, and stay
 * hidden when there is nothing to show.
 *
 * @param {{ entry: TimelineEntry, steps: TimelineStep[] }} props - The entry
 * and its steps
 * @returns {Markup} The disclosure
 */
const EntryDetails = ({ entry, steps }) => {
  const box = useRef(/** @type {HTMLDetailsElement | null} */ (null));
  const [cut, setCut] = useState(NOTHING_CUT);
  const folded = steps.length > 1;

  useLayoutEffect(() => {
    const body = box.current?.parentElement;
    if (!body) {
      return undefined;
    }

    const text = body.querySelector(':scope > .timeline-text');
    const note = body.querySelector(':scope > .timeline-note');
    const observer = new ResizeObserver(() => {
      const now = { text: isCut(text), note: isCut(note) };
      setCut(was =>
        was.text === now.text && was.note === now.note ? was : now
      );
    });
    for (const element of [text, note]) {
      if (element) {
        observer.observe(element);
      }
    }

    return () => observer.disconnect();
  }, [entry.text, entry.note]);

  return html`<${Disclosure}
    boxRef=${box}
    class="timeline-details"
    hidden=${!folded && !cut.text && !cut.note}
    label=${folded ? `${steps.length} events` : 'Full text'}
  >
    ${cut.text ? html`<p>${entry.content ?? entry.text}</p>` : null}
    ${cut.note && !folded ? html`<p class="muted">${entry.note}</p>` : null}
    ${folded ? html`<${History} steps=${steps} />` : null}
  <//>`;
};

/**
 * One entry: its time, its marker on the rail, and what happened, linked to
 * what it happened to.
 *
 * @param {{ entry: TimelineEntry }} props - The entry
 * @returns {Markup} The list item
 */
const TimelineItem = ({ entry }) => {
  const kind = TIMELINE_KINDS[entry.kind] ?? TIMELINE_KINDS.other;
  return html`<li
    class=${classes('timeline-entry', `tone-${kind.tone}`, entry.fresh && 'fresh')}
  >
    <span class="timeline-time"
      >${entry.at || !entry.body ? html`<${Time} at=${entry.at} />` : null}</span
    >
    <${Marker} icon=${kind.icon} />
    <div class="timeline-body">
      ${entry.body ?? html`<${EventSummary} entry=${entry} />`}
    </div>
  </li>`;
};

/**
 * @param {{entry:TimelineEntry}} props - Standard event text and details
 * @returns {Markup} Markup for the progression, or no content when hidden.
 */
function EventSummary({ entry }) {
  const steps = entry.steps ?? [];
  const folded = steps.length > 1;
  const title = entry.href?.includes('/jobs/')
    ? workTitle(entry.text ?? '')
    : entry.text;
  const text = entry.href
    ? html`<${TruncatedText} text=${title} original=${entry.text}
        ><a class="timeline-text" href=${entry.href}>${title}</a><//
      >`
    : html`<span class="timeline-text">${entry.content ?? entry.text}</span>`;

  return html`
    ${
      folded
        ? html`<${Progression} label=${entry.label} steps=${steps} />`
        : html`<span class="timeline-label">${entry.label}</span>`
    }
    ${entry.text ? text : null}
    ${entry.note ? html`<span class="timeline-note muted small">${entry.note}</span>` : null}
    ${folded || entry.text || entry.note ? html`<${EntryDetails} entry=${entry} steps=${steps} />` : null}
  `;
}
/**
 * Events as a timeline: the time on the left, a marker per event on a
 * vertical rail, and what happened on the right, linked to what it happened
 * to. An entry that folds several events of one subject shows their
 * progression, with each event behind its details.
 *
 * @param
 * {{ label: string, entries: TimelineEntry[], live?: boolean, empty?: Markup }}
 * props - The list's accessible name, the entries in the order shown, `live`
 * to have screen readers announce new entries, and what shows without any
 * @returns {Markup} The list, or the empty state, in a live region when `live`
 */
export const Timeline = ({ label, entries, live, empty }) => {
  const list =
    entries.length === 0
      ? (empty ?? html`<${Empty} title="Nothing has happened yet" />`)
      : html`<ol class="timeline" aria-label=${label}>
          ${entries.map(entry => html`<${TimelineItem} key=${entry.key} entry=${entry} />`)}
        </ol>`;
  if (!live) {
    return list;
  }

  // Screen readers announce only changes to a live region that was there
  // before them, so the region outlives the empty state: the list that
  // replaces it with the first entry is read out like every entry after it.
  return html`<div aria-live="polite" aria-relevant="additions">${list}</div>`;
};
