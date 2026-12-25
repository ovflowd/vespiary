import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons.mjs';
import { confirmAction, Modal } from '../../components/dialog.mjs';
import { RelatedRunAgain } from '../../components/job-actions.mjs';
import { RowActions } from '../../components/row-actions.mjs';
import { JobTitle, workTitle } from '../../components/truncated-text.mjs';
import { Badge, Card } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { plural, sentenceCase } from '../../lib/format.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { isAdmin } from '../../lib/rights.mjs';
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

/** How many review loops the card shows. */
const PREVIEWS = 5;

/** @typedef {{items:any[],reload:()=>Promise<void>}} Selection */

/** @param {Selection} props - Only the rows on screen */
function Dismiss({ items, reload }) {
  const selected = items.filter(item => item.needsAction);
  if (!isAdmin() || !selected.length) {
    return null;
  }
  const single = items.length === 1;
  const label = single ? 'Dismiss' : `Dismiss all shown (${selected.length})`;
  const name = workTitle(items[0].title, items[0].autopilot?.rootTitle);
  const effect = single
    ? `This permanently stops the review of “${name}”, cancels its waiting jobs and withdraws its pending questions. It does not approve the work or resolve findings. Check the last review before dismissing.`
    : 'This permanently stops the selected reviews, cancels their waiting jobs and withdraws pending questions. It does not approve any work or resolve findings. Check the last review before dismissing.';
  /** Leave active reviews and anything that started since the list loaded alone. */
  async function dismiss() {
    const confirmed = await confirmAction({
      title: single
        ? 'Dismiss this review loop?'
        : `Dismiss ${plural(selected.length, 'review loop')}?`,
      body: effect,
      confirmLabel: 'Dismiss',
      danger: true,
    });
    if (!confirmed) {
      return;
    }
    let failed = 0;
    for (const item of selected) {
      try {
        await api.post(`/jobs/${encodeURIComponent(item.id)}/review-loop`, {
          action: 'dismiss',
        });
      } catch {
        failed++;
      }
    }
    await reload();
    if (failed) {
      throw new Error(
        `Could not dismiss ${plural(failed, 'review loop')}. Check the updated list.`
      );
    }
  }
  return html`<${ActionButton}
    class="link small"
    label=${single ? `Dismiss ${name}` : label}
    opensDialog
    onClick=${dismiss}
    >${label}<//
  >`;
}

/** @type {Record<string,string>} */
const guidance = {
  'needs owner': 'Answer the review request',
  'needs owner decision': 'Decide how to proceed',
  'fix failed': 'Check the failed fix',
  stuck: 'Check the last review',
};

/** @param {Selection} props - Work and current loop state */
function Chains({ items, reload }) {
  return html`<ul class="review-chains small">
      ${items.map(
        item =>
          html`<li
            key=${item.id}
            class=${item.needsAction ? 'decision' : undefined}
          >
            <${JobTitle} job=${item} href=${href(jobPath(item.id))} />
            ${
              item.needsAction
                ? html`<span class="review-next"
                      >${item.unpublished ? 'Check why the branch could not be published' : guidance[item.status]}${item.findings > 0 && ` · ${plural(item.findings, 'blocker')}`}</span
                    >
                    <${Dismiss} items=${[item]} reload=${reload} />`
                : html`<${Badge} tone=${tones[item.status]}
                      >${sentenceCase(item.status ?? '')}<//
                    >
                    ${item.round ? html`<${Badge} plain>Round ${item.round}<//>` : null}`
            }
            <${RowActions}><${RelatedRunAgain} id=${item.id} /><//>
          </li>`
      )}
    </ul>
    ${items.filter(item => item.needsAction).length > 1 && html`<${Dismiss} items=${items} reload=${reload} />`}`;
}

/** Summarize active review work and link to individual decisions. */
export function ReviewOverview() {
  const [expanded, setExpanded] = useState(false);
  const { data, reload } = useResource(
    signal => api.get('/review/metrics', { signal }),
    [],
    { events: ['job.review', 'job.updated', 'job.queued'], intervalMs: 30000 }
  );
  if (!data) {
    return null;
  }
  const rounds = /** @type {number[]} */ (data.roundsToApproval);
  const items = /** @type {any[]} */ (data.items);
  return html`<${Card}
    class="overview-reviews"
    title="Review loops"
    actions=${html`<a class="card-link small" href=${href('/followups')}><span>Follow-ups</span>${data.followUpCount > 0 && html`<${Badge} tone="warn">${data.followUpCount} ${data.followUpCount === 1 ? 'needs' : 'need'} you<//>`}</a>`}
  >
    ${
      items.length
        ? html`${data.stuck > 0 && html`<p class="small">${plural(data.stuck, 'review loop')} waiting for a decision</p>`}
            <${Chains} items=${items.slice(0, PREVIEWS)} reload=${reload} />`
        : html`<p class="muted small">No active reviews.</p>`
    }
    ${
      items.length > 0 &&
      html`<footer class="card-more">
        <button
          class="link"
          aria-haspopup="dialog"
          onClick=${() => setExpanded(true)}
        >
          ${items.length > PREVIEWS ? `View all ${items.length}` : 'Open review loops'}
        </button>
      </footer>`
    }
    <${Modal}
      open=${expanded}
      title="All review loops"
      onClose=${() => setExpanded(false)}
    >
      <${Chains} items=${items} reload=${reload} />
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
