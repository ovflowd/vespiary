/** @import { TimelineKind, TimelineEntry } from '../../types.d.ts' */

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
export const EVERY_KIND = KINDS.map(([kind, label, text, note], index) => ({
  key: kind,
  at: Date.now() - (index * 7 + 1) * 60_000,
  kind,
  label,
  text,
  note,
  href: kind === 'other' ? undefined : '#/',
}));
