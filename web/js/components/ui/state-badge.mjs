import { dateTime, duration, sentenceCase } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { useTick } from '../../lib/use-poll.mjs';
import { Tooltip } from '../tooltip.mjs';
import { Badge } from './badge.mjs';

/** @import { Markup, Tone } from '../../types.d.ts' */

/** Badge tones shared by jobs, approvals, requests, agents and channels. */
const STATE_TONES = /** @type {Record<string, Tone>} */ ({
  queued: 'neutral',
  leased: 'info',
  running: 'info',
  succeeded: 'ok',
  failed: 'danger',
  cancelled: 'neutral',
  parked: 'warn',
  pending: 'warn',
  approved: 'ok',
  denied: 'danger',
  expired: 'neutral',
  open: 'warn',
  closed: 'neutral',
  working: 'info',
  idle: 'ok',
  starting: 'info',
  stale: 'warn',
  needs_login: 'warn',
  needs_setup: 'warn',
  stopped: 'neutral',
  connected: 'ok',
  connecting: 'info',
  needs_pairing: 'warn',
  error: 'danger',
  busy: 'info',
  blocked: 'danger',
  backoff: 'warn',
  'out-of-service': 'danger',
  degraded: 'warn',
  down: 'danger',
  applying: 'info',
  applied: 'ok',
  conflict: 'warn',
  unknown: 'neutral',
});

/**
 * A state as a badge in the tone that state has everywhere.
 *
 * @param {{ state: string | null | undefined, startedAt?: number | null }} props - The state, `unknown`
 * when missing, and the known start time of a running item
 * @returns {Markup} The badge
 */
export const StateBadge = ({ state, startedAt }) => {
  const value = state ?? 'unknown';
  if (value === 'running') {
    return html`<${RunningBadge} startedAt=${startedAt} />`;
  }

  return html`<${Badge} tone=${STATE_TONES[value] ?? 'neutral'}
    >${sentenceCase(value.replaceAll('_', ' '))}<//
  >`;
};

/** @param {{startedAt?:number|null}} props - The start time, when recorded
 * @returns {Markup} A running state and its live timing detail */
function RunningBadge({ startedAt }) {
  useTick(1000);
  const known = typeof startedAt === 'number' && Number.isFinite(startedAt);
  const detail = known
    ? html`Running for ${duration(Math.max(0, Date.now() - startedAt))}<br />
        Started ${dateTime(startedAt)}`
    : 'Start time unavailable';
  return html`<${Tooltip} content=${detail} focusable>
    <span class="badge info running-badge" tabindex="0">Running</span>
  <//>`;
}
