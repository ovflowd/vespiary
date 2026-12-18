import { useEffect, useState } from 'preact/hooks';
import { expect, userEvent, waitFor } from 'storybook/test';

import { dateTime } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { LiveIndicator } from '../live-indicator.mjs';
import { Timeline } from '../timeline.mjs';
import { Card, Empty } from '../ui.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */
/** @import { TimelineEntry, TimelineKind } from '../../types.d.ts' */

const MINUTE = 60_000;
const now = Date.now();

/**
 * A moment some minutes ago.
 *
 * @param {number} minutes - How long ago
 * @returns {number} Milliseconds since the epoch
 */
const ago = minutes => now - minutes * MINUTE;

/**
 * The details of a story's entries that show, after the timeline has had a
 * frame to measure what its lines cut off.
 *
 * @param {HTMLElement} root - The story's root
 * @returns {Promise<HTMLDetailsElement[]>} The details not hidden
 */
const shownDetails = async root => {
  await new Promise(resolve =>
    requestAnimationFrame(() => setTimeout(resolve))
  );

  return [...root.querySelectorAll('details')].filter(
    details => !details.hidden
  );
};

/**
 * Opens the one shown details of a story's timeline.
 *
 * @param {HTMLElement} root - The story's root
 * @returns {Promise<HTMLDetailsElement>} The details, open
 */
const openDetails = async root => {
  /** @type {HTMLDetailsElement[]} */
  let shown = [];
  await waitFor(async () => {
    shown = await shownDetails(root);
    await expect(shown).toHaveLength(1);
  });
  const [details] = /** @type {[HTMLDetailsElement]} */ (shown);
  await userEvent.click(
    /** @type {HTMLElement} */ (details.querySelector('summary'))
  );
  await expect(details.open).toBe(true);

  return details;
};

/** What each kind of entry says, as the Overview's feed words it. */
const KINDS = /** @type {[TimelineKind, string, string, string?][]} */ ([
  ['queued', 'Job queued', 'Add idempotency keys to POST /invoices'],
  ['started', 'Job started', 'Fix the flaky checkout total test in src/cart'],
  ['finished', 'Job finished', 'Add a skeleton loader to the order history'],
  [
    'failed',
    'Job failed',
    'Update the iOS deployment target to 17',
    'xcodebuild exited with 65',
  ],
  ['cancelled', 'Job cancelled', 'Translate the quick start into German'],
  [
    'parked',
    'Job parked',
    'Migrate the ledger table to numeric(20,4)',
    'Out of attempts: it needs a human',
  ],
  [
    'requeued',
    'Job requeued',
    'Retry Stripe webhooks with jittered backoff',
    'Resumed by Demo laptop',
  ],
  ['node-down', 'Node down', 'Node node-3 stopped heartbeating.'],
  ['node-up', 'Node back', 'Node node-3 is back.'],
  ['approval-requested', 'Approval requested', 'K7QF: Deploy acme-web v4.18.0'],
  [
    'approval-approved',
    'Approval approved',
    'H8WC',
    'Approved by Robin via Discord',
  ],
  [
    'approval-denied',
    'Approval denied',
    'Z3QL',
    'Denied by Alex via the dashboard',
  ],
  [
    'approval-closed',
    'Approval expired',
    'M6TV',
    'Expired: nobody decided in time',
  ],
  [
    'request',
    'Request opened',
    'Can we make invoices retry-safe?',
    'From Alex',
  ],
  ['paused', 'Orchestrator paused', 'It waits for its usage limit to reset.'],
  ['resumed', 'Orchestrator resumed', 'It is working again after 42 min.'],
  [
    'security',
    'Security advisories',
    'build-1 has 2 security advisories fixed in a newer version: Claude Code (2). Updates lists them.',
  ],
  [
    'security-resolved',
    'Advisories resolved',
    'build-1 has no security advisories with a fix left.',
  ],
  ['other', 'Alert', 'codex/backup hit a rate limit; it cools down.'],
]);

/** @type {TimelineEntry[]} */
const EVERY_KIND = KINDS.map(([kind, label, text, note], index) => ({
  key: kind,
  at: ago(index * 7 + 1),
  kind,
  label,
  text,
  note,
  href: kind === 'other' ? undefined : '#/',
}));

/** @type {TimelineEntry[]} */
const GROUPED = [
  {
    key: 'job:j3',
    at: ago(1),
    kind: 'finished',
    label: 'Job',
    text: 'smoke test job-3',
    href: '#/jobs/j3',
    steps: [
      { key: 1, at: ago(14), kind: 'queued', label: 'queued' },
      { key: 2, at: ago(12), kind: 'started', label: 'started' },
      { key: 3, at: ago(1), kind: 'finished', label: 'finished' },
    ],
  },
  {
    key: 'job:j4',
    at: ago(18),
    kind: 'failed',
    label: 'Job',
    text: 'Update the iOS deployment target to 17',
    note: 'xcodebuild exited with 65',
    href: '#/jobs/j4',
    steps: [
      { key: 4, at: ago(40), kind: 'started', label: 'started' },
      {
        key: 5,
        at: ago(31),
        kind: 'requeued',
        label: 'requeued',
        note: 'Retries after a failed attempt',
      },
      { key: 6, at: ago(26), kind: 'started', label: 'started' },
      {
        key: 7,
        at: ago(18),
        kind: 'failed',
        label: 'failed',
        note: 'xcodebuild exited with 65',
      },
    ],
  },
  {
    key: 'approval:a1',
    at: ago(25),
    kind: 'approval-approved',
    label: 'Approval',
    text: 'K7QF: Deploy acme-web v4.18.0 to production',
    note: 'Approved by Robin via Discord',
    href: '#/approvals?ref=K7QF',
    steps: [
      { key: 8, at: ago(33), kind: 'approval-requested', label: 'requested' },
      { key: 9, at: ago(25), kind: 'approval-approved', label: 'approved' },
    ],
  },
];

const LONG_TITLE =
  'Rewrite the invoice PDF renderer so that every locale the billing team supports gets its own date, number and currency formats, and the totals line up in right-to-left scripts too';
const LONG_ERROR =
  'npm test exited with 1: 3 of 412 tests failed. FAIL src/invoices/__tests__/pdf.test.ts › renders Arabic totals right to left: expected "١٢٣٫٤٥ ر.س" but received "123.45 SAR"; FAIL src/invoices/__tests__/pdf.test.ts › renders Japanese dates; FAIL src/invoices/__tests__/pdf.test.ts › keeps the totals column aligned';

/** @type {Meta<typeof Timeline>} */
export default {
  title: 'Data/Timeline',
  component: Timeline,
  args: { label: 'Latest events', entries: EVERY_KIND },
};

/**
 * Every kind with its icon, colour and label. Each text fits its two lines,
 * so no entry offers details.
 *
 * @type {StoryObj<typeof Timeline>}
 */
export const EveryKind = {
  play: async ({ canvasElement }) => {
    const shown = await shownDetails(canvasElement);
    await expect(shown).toHaveLength(0);
  },
};

/**
 * Consecutive events of one job, or one approval, fold into one entry: its
 * progression, the time of the latest, and every event behind its details.
 *
 * @type {StoryObj<typeof Timeline>}
 */
export const Grouped = {
  args: { entries: GROUPED },
  play: async ({ canvasElement }) => {
    const shown = await shownDetails(canvasElement);
    await expect(
      shown.map(details => details.querySelector('summary')?.textContent)
    ).toEqual(['3 events', '4 events', '2 events']);
    const [, retried] = /** @type {HTMLDetailsElement[]} */ (shown);
    await userEvent.click(
      /** @type {HTMLElement} */ (retried.querySelector('summary'))
    );
    await expect(retried).toHaveTextContent(
      /started.*requeued · Retries after a failed attempt.*started.*failed/
    );
  },
};

/**
 * Text longer than its two lines: the details offer all of what they cut
 * off.
 *
 * @type {StoryObj<typeof Timeline>}
 */
export const LongText = {
  args: {
    entries: [
      {
        key: 'long',
        at: ago(3),
        kind: 'failed',
        label: 'Job failed',
        text: LONG_TITLE,
        note: LONG_ERROR,
        href: '#/',
      },
      { .../** @type {TimelineEntry} */ (EVERY_KIND[1]), at: ago(9) },
    ],
  },
  play: async ({ canvasElement }) => {
    const details = await openDetails(canvasElement);
    await expect(details).toHaveTextContent(LONG_ERROR);
    // A wide card fits the title in its two lines: then it is not repeated.
    const title = /** @type {HTMLElement} */ (
      canvasElement.querySelector('.timeline-text')
    );
    const titleCut = title.scrollHeight - title.clientHeight > 1;
    await expect(details.textContent?.includes(LONG_TITLE)).toBe(titleCut);
  },
};

/**
 * Only the note is too long: the details offer the note, not the short text
 * again.
 *
 * @type {StoryObj<typeof Timeline>}
 */
export const LongNote = {
  args: {
    entries: [
      {
        key: 'long-note',
        at: ago(3),
        kind: 'failed',
        label: 'Job failed',
        text: 'Fix login',
        note: LONG_ERROR,
        href: '#/',
      },
    ],
  },
  play: async ({ canvasElement }) => {
    const details = await openDetails(canvasElement);
    await expect(details.querySelectorAll('p')).toHaveLength(1);
    await expect(details).toHaveTextContent(LONG_ERROR);
  },
};

/**
 * In a narrow card, text that a wide one shows whole is cut off, so the
 * details offer it there too.
 *
 * @type {StoryObj<typeof Timeline>}
 */
export const NarrowCard = {
  render: args =>
    html`<div style="max-width: 18rem"><${Timeline} ...${args} /></div>`,
  args: {
    entries: [
      {
        key: 'narrow',
        at: ago(2),
        kind: 'started',
        label: 'Job started',
        text: 'Add idempotency keys to POST /invoices so that clients can retry safely on flaky networks',
        href: '#/',
      },
    ],
  },
  play: async ({ canvasElement }) => {
    const details = await openDetails(canvasElement);
    await expect(details).toHaveTextContent(/retry safely on flaky networks/);
  },
};

/** @type {StoryObj<typeof Timeline>} */
export const NothingYet = { args: { entries: [] } };

/**
 * A live timeline that is empty until its first entry arrives a moment after
 * it renders.
 *
 * @param {any} props - The timeline's props
 * @returns {any} The timeline
 */
const FirstArrival = props => {
  const [entries, setEntries] = useState(/** @type {TimelineEntry[]} */ ([]));
  useEffect(() => {
    const timer = setTimeout(
      () =>
        setEntries([
          { .../** @type {TimelineEntry} */ (EVERY_KIND[0]), fresh: true },
        ]),
      100
    );

    return () => clearTimeout(timer);
  }, []);

  return html`<${Timeline} ...${props} entries=${entries} live=${true} />`;
};

/**
 * The live region is there before the first entry, so screen readers
 * announce that entry as it replaces the empty state.
 *
 * @type {StoryObj<typeof Timeline>}
 */
export const FirstEntryArrives = {
  render: args => html`<${FirstArrival} ...${args} />`,
  play: async ({ canvasElement }) => {
    const region = canvasElement.querySelector('[aria-live="polite"]');
    await expect(region).toHaveTextContent('Nothing has happened yet');
    await waitFor(() =>
      expect(region?.querySelector('li.timeline-entry')).not.toBeNull()
    );
    await expect(canvasElement.querySelector('[aria-live="polite"]')).toBe(
      region
    );
  },
};

/** @type {StoryObj<typeof Timeline>} */
export const CustomEmpty = {
  args: {
    entries: [],
    empty: html`<${Empty} title="No activity yet">
      <p class="small">
        Jobs, requests, approvals and alerts appear here as they happen.
      </p>
    <//>`,
  },
};

/**
 * A job's own timeline, oldest first, with a retry still to come.
 *
 * @type {StoryObj<typeof Timeline>}
 */
export const OldestFirst = {
  args: {
    label: 'What happened to the job',
    entries: [
      {
        key: 'created',
        at: ago(48),
        kind: 'queued',
        label: 'Created',
        text: 'By main',
        note: dateTime(ago(48)),
      },
      { key: 'started', at: ago(45), kind: 'started', label: 'Started' },
      {
        key: 'finished',
        at: ago(30),
        kind: 'failed',
        label: 'Failed',
        note: 'Ran for 15m 2s · exit code 1',
      },
      {
        key: 'retry',
        at: now + 5 * MINUTE,
        kind: 'requeued',
        label: 'Retries',
        note: 'The last attempt ended with exit code 1',
      },
    ],
  },
};

/**
 * As the Overview shows it: in a card whose title says whether events still
 * arrive, the newest entry just arrived and sliding in (unless the system
 * asks for reduced motion).
 *
 * @type {StoryObj<typeof Timeline>}
 */
export const LiveInACard = {
  render: args =>
    html`<${Card}
      title="Live activity"
      class="activity-card"
      actions=${html`<${LiveIndicator} state="open" />`}
    >
      <${Timeline} ...${args} live=${true} />
    <//>`,
  play: async ({ canvasElement }) => {
    const region = canvasElement.querySelector('[aria-live="polite"]');
    await expect(region?.querySelector('ol.timeline')).not.toBeNull();
  },
  args: {
    entries: [
      { .../** @type {TimelineEntry} */ (GROUPED[0]), fresh: true },
      ...GROUPED.slice(1),
      .../** @type {TimelineEntry[]} */ (EVERY_KIND.slice(7, 10)),
    ],
  },
};
