import { api } from '../lib/api.mjs';
import { html } from '../lib/html.mjs';
import { may } from '../lib/rights.mjs';
import { href, jobPath } from '../lib/router.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { CopyButton } from './buttons/copy-button.mjs';
import { Disclosure } from './disclosure.mjs';
import { Ago } from './exact-time.mjs';
import { PushBranch } from './job-actions.mjs';
import { Notice } from './notice.mjs';
import { FreshReview } from './review-decisions.mjs';

/** @import { Markup } from '../types.d.ts' */
/**
 * @param {{reason:string,job:any,reload:()=>void}} props - Failed publication
 * @returns {Markup} Markup for the details.
 */
function Recovery({ reason, job, reload }) {
  const id = reason.match(/on node (n_[a-z0-9]+)/i)?.[1];
  const workId = job.autopilot.workId ?? job.id;
  const node = useResource(
    signal =>
      id ? api.get(`/nodes/${id}`, { signal }) : Promise.resolve(null),
    [id]
  );
  const work = useResource(
    signal =>
      workId !== job.id && may('steer', { id: job.projectId })
        ? api.get(`/jobs/${encodeURIComponent(workId)}`, { signal })
        : Promise.resolve(null),
    [workId, job.id]
  );
  const target = workId === job.id ? job : work.data;
  const name =
    node.data?.name ??
    id?.slice(0, 10) ??
    reason.match(/on node (.+?)\.(?: |$)/)?.[1] ??
    'the original node';
  if (target?.metadata?.pushed) {
    return html`<p>
        The saved branch has since been published. Check the latest review
        before landing.
      </p>
      <${Details} reason=${reason} node=${node.data} />`;
  }

  return html`<p>
      Check the destination branch and push permissions. Retry with the saved
      commit on ${name}.
    </p>
    <div class="row">
      ${workId !== job.id && html`<a href=${href(jobPath(workId))}>Open fix job</a>`}
      ${
        target &&
        html`<${PushBranch}
          labelled
          job=${target}
          label=${`Retry publish on ${name}`}
          reload=${() => {
            work.reload();
            reload();
          }}
        />`
      }
    </div>
    <${Details} reason=${reason} node=${node.data} />`;
}

/**
 * @param {{reason:string,node?:any}} props - Preserve the full diagnostic for copying
 * @returns {Markup} Markup for “Details”.
 */
function Details({ reason, node }) {
  const parts = reason.split(/(\b(?:[jn]_[a-z0-9]{10,}|[0-9a-f]{40,64})\b)/gi);
  return html`<${Disclosure} label="Details">
    <pre>
${parts.map((part, i) => (i % 2 ? html`<code>${node?.id === part ? node.name : part.slice(0, 9)}</code>` : part))}</pre>
    <${CopyButton} text=${reason} label="Copy details" />
  <//>`;
}

/**
 * @param {{series:any}} props - Stuck review series
 * @returns {Markup} When the review failed and on which version.
 */
function FailedOn({ series }) {
  const { failureAt, failureVersion, history } = series;
  const at = failureAt ?? history?.at(-1)?.finishedAt;
  return html`<p class="muted">
    Failed ${at ? html`<${Ago} at=${at} />` : 'at an unknown time'} on
    ${failureVersion ? ` Vespiary ${failureVersion}` : ' a version that was not recorded'}.
  </p>`;
}

/**
 * @param {{job:any,owner:boolean,publish:boolean,reload:()=>void}} props - Loop diagnostic
 * @returns {Markup} Markup for “Publish failed”, or no content when hidden.
 */
export function ReviewProblem({ job, owner, publish, reload }) {
  const { reason, status: phase } = job.autopilot;
  // The review card already explains these outcomes.
  if (!reason || phase === 'stopped' || phase === 'approved') {
    return null;
  }
  if (publish) {
    return html`<${Notice} tone="warn" title="Publish failed"
      ><${Recovery} key=${reason} reason=${reason} job=${job} reload=${reload}
    /><//>`;
  }
  if (phase === 'stuck' && reason.startsWith('Review report refused')) {
    return html`<${Notice} tone="warn" title="Review report refused">
      <p>${reason}</p>
      ${may('queue', { id: job.projectId }) && html`<${FreshReview} id=${job.autopilot.reviewId} reload=${reload} />`}
    <//>`;
  }
  const summary = reason.split(/(?<=\.)\s/)[0];
  return html`<${Notice}
    tone=${owner ? 'warn' : 'info'}
    title=${owner ? 'Review needs attention' : 'Review note'}
  >
    <p>
      ${summary.length > 140 || /[jn]_[a-z0-9]{10,}|[a-f0-9]{40}/i.test(summary) ? 'See details for the full review report.' : summary}
    </p>
    ${phase === 'stuck' && html`<${FailedOn} series=${job.autopilot} />`}
    ${owner && html`<p>Check the latest review and resolve outstanding blockers before landing.</p>`}
    <${Details} reason=${reason} />
  <//>`;
}
