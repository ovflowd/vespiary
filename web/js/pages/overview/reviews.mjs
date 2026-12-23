import { useState } from 'preact/hooks';

import { Modal } from '../../components/dialog.mjs';
import { RelatedRunAgain } from '../../components/job-actions.mjs';
import { RowActions } from '../../components/row-actions.mjs';
import { JobTitle } from '../../components/truncated-text.mjs';
import { Badge, Card } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { sentenceCase } from '../../lib/format.mjs';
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
    <${Badge} tone=${tones[item.status]}>${sentenceCase(item.status ?? '')}<//>
    ${item.round ? html`<${Badge} plain>Round ${item.round}<//>` : null}
    <${RowActions}><${RelatedRunAgain} id=${item.id} /><//>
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
    actions=${html`<a class="small" href=${href('/followups')}><span>Follow-ups</span>${data.followUpCount > 0 && html`<${Badge} tone="warn">${data.followUpCount} ${data.followUpCount === 1 ? 'needs' : 'need'} you<//>`}</a>`}
  >
    <p class="small">
      ${data.stuck} ${data.stuck === 1 ? 'item' : 'items'} stuck,
      ${data.converging} converging
    </p>
    ${
      items.length
        ? html`<ul class="review-chains small">
            ${items.slice(0, 5).map(item => html`<${Chain} key=${item.id} item=${item} />`)}
          </ul>`
        : html`<p class="muted small">No active reviews.</p>`
    }
    ${
      items.length > 0 &&
      html`<footer class="small">
        <button
          class="ghost small"
          aria-haspopup="dialog"
          onClick=${() => setExpanded(true)}
        >
          View all ${items.length}
        </button>
      </footer>`
    }
    <${Modal}
      open=${expanded}
      title="All review loops"
      onClose=${() => setExpanded(false)}
    >
      <ul class="review-chains small">
        ${items.map(item => html`<${Chain} key=${item.id} item=${item} />`)}
      </ul>
      ${
        data.approvalRate !== null &&
        html`<footer class="small muted">
          Approval rate ${Math.round(data.approvalRate * 100)}%
          ${rounds.length > 0 && ` · Mean rounds to approval ${(rounds.reduce((sum, n) => sum + n, 0) / rounds.length).toFixed(1)}`}
        </footer>`
      }
    <//>
  <//>`;
}
