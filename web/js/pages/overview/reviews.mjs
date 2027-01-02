import { bulkQuantity } from '../../components/bulk-confirmation.mjs';
import { useBulkResults } from '../../components/bulk-results.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { RelatedRunAgain } from '../../components/job-actions.mjs';
import { FreshReview } from '../../components/review-decisions.mjs';
import {
  ActionsCell,
  RowAction,
  RowActions,
} from '../../components/row-actions.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { JobTitle, workTitle } from '../../components/truncated-text.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { Card } from '../../components/ui/card.mjs';
import {
  ACTIONS_COLUMN,
  DataTable,
  SELECT_COLUMN,
} from '../../components/ui/data-table.mjs';
import { Empty } from '../../components/ui/empty.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { PageHeader } from '../../components/ui/page-header.mjs';
import { api } from '../../lib/api.mjs';
import { useBulk } from '../../lib/bulk.mjs';
import { plural, sentenceCase } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { may } from '../../lib/rights.mjs';
import { href, jobPath } from '../../lib/router.mjs';
import { useResource } from '../../lib/use-resource.mjs';

/** @import { BulkResult } from '../../components/bulk-results.mjs' */
/** @import { Markup, Resource, Tone } from '../../types.d.ts' */

/** @type {Record<string,Tone>} */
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

/** @typedef {{id:string,projectId?:string,title:string,status:string,needsAction:boolean,dismissible:boolean,unpublished:boolean,refusedReviewId?:string,findings:number,round?:number}} ReviewLoop */
/** @typedef {{items:ReviewLoop[],paused?:boolean,stuck:number,followUpCount:number,approvalRate:number|null,roundsToApproval:number[]}} ReviewMetrics */
/** @typedef {{items:ReviewLoop[],reload:()=>Promise<void>,all?:boolean}} Selection */

/**
 * @param {ReviewLoop} item - A review loop
 * @returns {boolean} Whether the viewer may dismiss it
 */
const mayDismiss = item =>
  item.dismissible && may('steer', { id: item.projectId });

/** @param {ReviewLoop[]} items - Confirmed selection
 * @returns {Promise<Set<string>>} Loops the server could not dismiss */
async function dismissLoops(items) {
  if (items.length === 1) {
    await api.post(`/jobs/${encodeURIComponent(items[0].id)}/review-loop`, {
      action: 'dismiss',
    });
    return new Set();
  }
  const { skipped } = await api.post('/review/loops/dismiss', {
    ids: items.map(item => item.id),
  });
  return new Set(skipped);
}

/**
 * @param {Selection & {report?:(items:BulkResult[])=>void}} props - The loops the administrator is confirming
 * @returns {()=>Promise<void>} Confirm and dismiss these loops
 */
function dismissal({ items, reload, report }) {
  const single = items.length === 1;
  const name = single ? workTitle(items[0].title) : '';
  const effect = single
    ? `This permanently stops the review of “${name}”, cancels its waiting jobs and withdraws its pending questions. Any review reports and findings stay in the job history.`
    : undefined;
  /** Leave active reviews and anything that started since the list loaded alone. */
  async function dismiss() {
    const confirmed = await confirmAction({
      title: single
        ? 'Dismiss this review loop?'
        : `Dismiss ${plural(items.length, 'review loop')}?`,
      body: single && !report ? effect : undefined,
      bulk:
        single && !report
          ? undefined
          : {
              description:
                'These review loops stop permanently, cancelling waiting jobs and withdrawing pending questions.',
              items: items.map(item => ({
                title: workTitle(item.title),
                detail: item.status,
              })),
            },
      confirmLabel:
        single && !report
          ? 'Dismiss'
          : `Dismiss ${bulkQuantity(items.length, 'review loop')}`,
      danger: true,
    });
    if (!confirmed) {
      return;
    }
    try {
      const missed = await dismissLoops(items);
      report?.(
        items.map(item => ({
          job: item.id,
          title: workTitle(item.title),
          icon: 'eye',
          reason: missed.has(item.id)
            ? 'No reason was returned. Check the updated review loop.'
            : undefined,
        }))
      );
    } finally {
      await reload();
    }
  }
  return dismiss;
}

/** @param {{item:ReviewLoop,reload:()=>Promise<void>}} props - Single loop
 * @returns {Markup} Row action */
function Dismiss({ item, reload }) {
  return html`<${RowAction}
    icon="archive"
    title="Dismiss"
    label=${`Dismiss ${workTitle(item.title)}`}
    opensDialog
    onClick=${dismissal({ items: [item], reload })}
  />`;
}

/** @type {Record<string,string>} */
const guidance = {
  'needs owner': 'Answer the review request',
  'needs owner decision': 'Decide how to proceed',
  'fix failed': 'Check the failed fix',
  stuck: 'Check the last review',
};

/**
 * @param {{item:ReviewLoop,reload:()=>void}} props - Review loop row
 * @returns {Markup} The row's rerun or recovery action.
 */
function LoopRunAgain({ item, reload }) {
  if (item.refusedReviewId && may('queue', { id: item.projectId })) {
    return html`<${FreshReview}
      iconOnly
      id=${item.refusedReviewId}
      reload=${reload}
    />`;
  }
  return html`<${RelatedRunAgain} id=${item.refusedReviewId ?? item.id} />`;
}

/**
 * @param {{item:ReviewLoop,held?:boolean}} props - Current state of one loop
 * @returns {Markup} The next review step or completion status, when available
 */
function LoopStatus({ item, held }) {
  if (item.needsAction) {
    if (item.refusedReviewId) {
      return html`<span class="review-next"
        >Report refused. Run the review again</span
      >`;
    }
    const next = item.unpublished
      ? 'Check why the branch could not be published'
      : guidance[item.status];
    return html`<span class="review-next"
      >${next}${item.findings > 0 && ` · ${plural(item.findings, 'blocker')}`}</span
    >`;
  }
  // The card says once why these wait.
  if (held) {
    return null;
  }
  return html`<${Badge} tone=${tones[item.status]}
      >${sentenceCase(item.status)}<//
    >
    ${item.round ? html`<${Badge} plain>Round ${item.round}<//>` : null}`;
}

/**
 * @param {Selection & {paused?:boolean,summary?:Markup,setResults:(items:BulkResult[])=>void}} props - Work and current loop state
 * @returns {Markup} The review loop rows and available bulk controls
 */
function Chains({ items, reload, all, paused, summary, setResults }) {
  const eligible = items.filter(mayDismiss);
  const bulk = useBulk(
    'reviews',
    eligible,
    item => item.id,
    item => workTitle(item.title)
  );
  const dismiss = dismissal({
    items: bulk.selected,
    report: setResults,
    /** End selection and refresh the review list. */
    reload: async () => {
      bulk.clear();
      await reload();
    },
  });
  const toolbar = bulk.bar(
    [{ label: 'Dismiss', icon: 'archive', run: dismiss }],
    undefined,
    false
  );
  if (all) {
    return html`${toolbar}<${LoopTable}
        ...${{ items, paused, reload, active: bulk.active, check: bulk.check }}
      />`;
  }
  return html`${toolbar}
    <${Card}
      title="Review loops"
      actions=${html`<a class="card-link small" href=${href('/review-loops')}>All review loops</a>`}
    >
      ${summary}
      ${
        items.length
          ? html`<ul class="review-chains small">
              ${items.map(item => {
                const held = paused && item.status === 'pending';
                return html`<li
                  key=${item.id}
                  class=${item.needsAction ? 'decision' : undefined}
                >
                  ${mayDismiss(item) && bulk.check(item)}<${JobTitle}
                    job=${item}
                    href=${href(jobPath(item.id))}
                  />
                  <${LoopStatus} item=${item} held=${held} />
                  ${mayDismiss(item) && html`<${Dismiss} item=${item} reload=${reload} />`}
                  <${RowActions}
                    ><${LoopRunAgain} item=${item} reload=${reload}
                  /><//>
                </li>`;
              })}
            </ul>`
          : html`<p class="muted small">No active reviews.</p>`
      }
    <//>`;
}

/** Load the scoped list and keep the latest dismissal result while it refreshes.
 * @returns {Resource<ReviewMetrics> & ReturnType<typeof useBulkResults>} Current metrics and dismissal report */
function useReviewLoops() {
  const metrics = useResource(
    signal => api.get('/review/metrics', { signal }),
    [],
    {
      events: ['job.review', 'job.updated', 'job.queued', 'settings.changed'],
      intervalMs: 30000,
    }
  );
  return { ...metrics, ...useBulkResults('review loop', 'dismissed') };
}

/**
 * @param {{data:ReviewMetrics}} props - Why reviews are waiting
 * @returns {Markup} Current blockers and the review autopilot status
 */
function WaitingSummary({ data }) {
  return html` ${data.paused && html`<p class="small">Review autopilot is paused. Pending reviews wait until you resume it.</p>`}
  ${data.stuck > 0 && html`<p class="small">${plural(data.stuck, 'review loop')} waiting for a decision</p>`}`;
}

/** Summarize active review work and link to the full list.
 * @returns {Markup} The overview of waiting review loops, or null when hidden
 */
export function ReviewOverview() {
  const { data, reload, report, setResults } = useReviewLoops();
  if (!data) {
    return null;
  }
  return html`<div class="stack overview-reviews">
    ${report}
    <${Chains}
      items=${data.items.slice(0, PREVIEWS)}
      reload=${reload}
      paused=${data.paused}
      summary=${html`<${WaitingSummary} data=${data} />`}
      setResults=${setResults}
    />
  </div>`;
}

/** List all review loops, including those held by the global pause.
 * @returns {Markup} The review loop registry with its status and actions
 */
export function ReviewLoopsPage() {
  const { data, loading, error, reload, report, setResults } = useReviewLoops();
  const followUps = data?.followUpCount ?? 0;
  return html`<${PageHeader} title="Review loops">
      <a href=${href('/followups')}
        >Follow-ups${followUps ? ` (${followUps} ${followUps === 1 ? 'needs' : 'need'} your decision)` : ''}</a
      >
    <//>
    <${ErrorNotice} error=${error} />
    ${loading && html`<${SkeletonCard} />`}
    ${
      data &&
      html`<div class="stack">
        <${WaitingSummary} data=${data} />
        ${report}
        ${
          data.items.length
            ? html`<${Chains}
                items=${data.items}
                reload=${reload}
                paused=${data.paused}
                setResults=${setResults}
                all
              />`
            : html`<${Card}><${Empty} title="No active reviews" /><//>`
        }
        ${
          data.approvalRate !== null &&
          html`<footer class="small muted">
            Approval rate ${Math.round(data.approvalRate * 100)}%
            ${data.roundsToApproval.length > 0 && ` · Mean rounds to approval ${(data.roundsToApproval.reduce((sum, n) => sum + n, 0) / data.roundsToApproval.length).toFixed(1)}`}
          </footer>`
        }
      </div>`
    }`;
}

/** @param {Selection & {paused?:boolean,active:boolean,check:(row:ReviewLoop)=>Markup}} props - All review loops
 * @returns {Markup} Review status and decisions */
function LoopTable({ items, paused, reload, active, check }) {
  return html`<${DataTable}
    card
    caption="Review loops"
    columns=${[active ? SELECT_COLUMN : null, 'Work', 'Status', ACTIONS_COLUMN]}
  >
    ${items.map(
      item =>
        html`<tr key=${item.id}>
          ${active && html`<td class="select-cell">${mayDismiss(item) && check(item)}</td>`}
          <th scope="row">
            <${JobTitle} job=${item} href=${href(jobPath(item.id))} />
          </th>
          <td>
            <${LoopStatus}
              item=${item}
              held=${paused && item.status === 'pending'}
            />
          </td>
          <${ActionsCell}
            >${mayDismiss(item) && html`<${Dismiss} item=${item} reload=${reload} />`}<${LoopRunAgain}
              item=${item}
              reload=${reload}
          /><//>
        </tr>`
    )}
  <//>`;
}
