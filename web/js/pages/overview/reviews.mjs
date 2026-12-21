import { useState } from 'preact/hooks';

import { RelatedRunAgain } from '../../components/job-actions.mjs';
import { JobTitle } from '../../components/truncated-text.mjs';
import { Badge, Card } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { href, jobPath } from '../../lib/router.mjs';

/** @type {Record<string,import('../../types.d.ts').Tone>} */
const tones = {
  fixing: 'info',
  reviewing: 'info',
  pending: 'warn',
  'needs owner': 'warn',
  'needs owner decision': 'warn',
  stuck: 'danger',
  'fix failed': 'danger',
  converging: 'ok',
  flat: 'warn',
  diverging: 'danger',
};

/** @param {{item:any}} props - Work item and current loop state */
const Chain = ({ item }) =>
  html`<li>
    <${JobTitle} job=${item} href=${href(jobPath(item.id))} />
    <${RelatedRunAgain} id=${item.id} />
    <span class="row">
      ${item.round ? html`<${Badge} plain>Round ${item.round}<//>` : null}
      <${Badge} tone=${tones[item.status]}>${item.status}<//>
      <${Badge} tone=${tones[item.trend]}>${item.trend}<//>
    </span>
  </li>`;

/** Summarize active review work and link to individual decisions. */
export function ReviewOverview() {
  const [expanded, setExpanded] = useState(false);
  const { data } = useResource(
    signal => api.get('/review/metrics', { signal }),
    [],
    { events: ['job.review'] }
  );
  if (!data) {
    return null;
  }
  const rounds = /** @type {number[]} */ (data.roundsToApproval);
  const items = /** @type {any[]} */ (data.items);
  return html`<${Card}
    class="overview-reviews"
    title="Review loops"
    actions=${html`<a class="small" href=${href('/followups')}><span>Review follow-ups</span><${Badge}>${data.followUpCount}<//></a>`}
  >
    <p class="small">
      ${data.stuck} ${data.stuck === 1 ? 'item' : 'items'} stuck,
      ${data.converging} converging
    </p>
    ${
      items.length
        ? html`<ul class="review-chains small">
            ${items.slice(0, expanded ? undefined : 6).map(item => html`<${Chain} key=${item.id} item=${item} />`)}
          </ul>`
        : html`<p class="muted small">No active reviews.</p>`
    }
    ${items.length > 6 && html`<button class="small" aria-expanded=${expanded} onClick=${() => setExpanded(!expanded)}>${expanded ? 'Show less' : `View all ${items.length}`}</button>`}
    ${
      data.approvalRate !== null &&
      html`<footer class="small muted">
        Approval rate ${Math.round(data.approvalRate * 100)}%
        ${rounds.length > 0 && ` · Mean rounds to approval ${(rounds.reduce((sum, n) => sum + n, 0) / rounds.length).toFixed(1)}`}
      </footer>`
    }
  <//>`;
}
