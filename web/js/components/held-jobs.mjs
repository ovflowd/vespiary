import { dateTime } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { patchSection } from '../lib/settings.mjs';
import { refreshStatus, status } from '../lib/status.mjs';
import { ActionButton } from './buttons.mjs';
import { Notice } from './notice.mjs';

/** Resume existing series without changing the policy for new reviews. */
const resume = async () => {
  await patchSection('swarm', { review: { paused: false } });
  await refreshStatus();
};

/**
 * @param {{held?: import('../types.d.ts').Status['held'], admin?:boolean}} props - Visible holds and setting access
 */
export const HeldJobs = ({
  held = status.value?.held,
  admin = isAdmin(),
} = {}) => {
  if (!held?.total) {
    return null;
  }
  const reasons = Object.entries(held.reasons);
  const why = reasons
    .map(([reason, count]) =>
      reasons.length === 1 ? reason : `${count} ${reason}`
    )
    .join(', ');
  return html`<${Notice} tone="warn" role="status">
    <strong
      >${held.total} ${held.total === 1 ? 'job' : 'jobs'} held: ${why}</strong
    >
    ${held.until ? html`<p>The first limit resets ${dateTime(held.until)}.</p>` : null}
    ${admin && held.reasons['review autopilot is paused'] ? html`<${ActionButton} onClick=${resume}>Resume<//>` : null}
  <//>`;
};
