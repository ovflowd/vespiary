import { sentenceCase } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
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
 * @param {{ state: string | null | undefined }} props - The state, `unknown`
 * when missing
 * @returns {Markup} The badge
 */
export const StateBadge = ({ state }) => {
  const value = state ?? 'unknown';

  return html`<${Badge} tone=${STATE_TONES[value] ?? 'neutral'}
    >${sentenceCase(value.replaceAll('_', ' '))}<//
  >`;
};
